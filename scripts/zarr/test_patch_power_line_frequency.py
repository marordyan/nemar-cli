#!/usr/bin/env python3
"""Unit tests for the pure helpers in patch_power_line_frequency.py (no mocks:
plan_patches is exercised with a real resolver function, not a fake)."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from catalog_standin import base_url, serve_catalog  # type: ignore[import-not-found]
from generate_zarr import power_line_frequency_for  # type: ignore[import-not-found]
from patch_power_line_frequency import (  # type: ignore[import-not-found]  # noqa: E402
    current_electrode_positions,
    current_plf,
    current_value_descriptions,
    events_meta_key,
    plan_patches,
    set_electrode_positions,
    set_plf,
    set_value_descriptions,
    store_meta_key,
)


class TestStoreMetaKey(unittest.TestCase):
    def test_builds_root_zarr_json_key(self):
        self.assertEqual(
            store_meta_key("on007139", "sub-01/eeg/sub-01_task-rest_eeg.zarr"),
            "on007139/zarr/sub-01/eeg/sub-01_task-rest_eeg.zarr/zarr.json",
        )

    def test_strips_stray_slashes(self):
        self.assertEqual(store_meta_key("nm000132", "/a.zarr/"), "nm000132/zarr/a.zarr/zarr.json")


class TestCurrentPlf(unittest.TestCase):
    def test_reads_value(self):
        self.assertEqual(current_plf({"attributes": {"power_line_frequency": 60.0}}), 60.0)

    def test_none_when_unset_or_no_attributes(self):
        self.assertIsNone(current_plf({"attributes": {"format": "x"}}))
        self.assertIsNone(current_plf({}))
        self.assertIsNone(current_plf({"attributes": None}))


class TestSetPlf(unittest.TestCase):
    def test_adds_and_preserves(self):
        doc = {"attributes": {"format": "biosigio-zarr", "channel_groups": ["eeg_250hz"]}}
        set_plf(doc, 50.0)
        self.assertEqual(doc["attributes"]["power_line_frequency"], 50.0)
        self.assertEqual(doc["attributes"]["channel_groups"], ["eeg_250hz"])

    def test_creates_attributes_when_missing(self):
        doc: dict = {"zarr_format": 3}
        set_plf(doc, 60.0)
        self.assertEqual(doc["attributes"]["power_line_frequency"], 60.0)


class TestPlanPatches(unittest.TestCase):
    def test_resolves_and_filters(self):
        stores = [
            {"path": "sub-01/eeg/sub-01_eeg.set", "zarr": "sub-01/eeg/sub-01_eeg.zarr"},
            {"path": "sub-02/eeg/sub-02_eeg.set", "zarr": "sub-02/eeg/sub-02_eeg.zarr"},
            {"zarr": "broken.zarr"},  # no path -> skipped
        ]
        table = {"sub-01/eeg/sub-01_eeg.set": 60.0}  # sub-02 declares none

        def resolve(path: str):
            return table.get(path)

        out = plan_patches(stores, resolve)
        self.assertEqual(out, [("sub-01/eeg/sub-01_eeg.zarr", "sub-01/eeg/sub-01_eeg.set", 60.0)])


class TestPlanPatchesRefusesNonFinite(unittest.TestCase):
    """#2192: the patch script resolves through the converter's own
    `power_line_frequency_for`, so a sidecar holding a non-finite value plans no
    patch, and the store root it would have written never gets one."""

    def test_only_the_finite_sidecar_is_planned(self):
        literals = ("Infinity", "-Infinity", "NaN", "1e999", "60")
        stores, head = [], set()
        with tempfile.TemporaryDirectory() as repo:
            for i, literal in enumerate(literals):
                rec = f"sub-{i:02d}/eeg/sub-{i:02d}_task-rest_eeg.set"
                sidecar = rec.replace(".set", ".json")
                os.makedirs(os.path.join(repo, os.path.dirname(rec)))
                with open(os.path.join(repo, sidecar), "w", encoding="utf-8") as fh:
                    fh.write(f'{{"PowerLineFrequency": {literal}}}')
                head.add(sidecar)
                stores.append({"path": rec, "zarr": rec.replace(".set", ".zarr")})

            def resolve(path: str):
                return power_line_frequency_for(repo, path, head, "HEAD")

            out = plan_patches(stores, resolve)
        self.assertEqual(
            out,
            [("sub-04/eeg/sub-04_task-rest_eeg.zarr", "sub-04/eeg/sub-04_task-rest_eeg.set", 60.0)],
        )


class TestEventsMetaKey(unittest.TestCase):
    def test_builds_events_zarr_json_key(self):
        self.assertEqual(
            events_meta_key("on007139", "sub-01/eeg/sub-01_task-rest_eeg.zarr"),
            "on007139/zarr/sub-01/eeg/sub-01_task-rest_eeg.zarr/events/zarr.json",
        )

    def test_strips_stray_slashes(self):
        self.assertEqual(
            events_meta_key("nm000132", "/a.zarr/"),
            "nm000132/zarr/a.zarr/events/zarr.json",
        )


class TestCurrentValueDescriptions(unittest.TestCase):
    def test_reads_dict(self):
        doc = {"attributes": {"value_descriptions": {"21": "face"}}}
        self.assertEqual(current_value_descriptions(doc), {"21": "face"})

    def test_none_when_absent(self):
        self.assertIsNone(current_value_descriptions({"attributes": {"format": "x"}}))
        self.assertIsNone(current_value_descriptions({}))
        self.assertIsNone(current_value_descriptions({"attributes": None}))

    def test_none_when_not_a_dict(self):
        self.assertIsNone(
            current_value_descriptions({"attributes": {"value_descriptions": "oops"}})
        )


class TestSetValueDescriptions(unittest.TestCase):
    def test_adds_and_preserves(self):
        doc = {"attributes": {"n_events": 5, "label_map": {}}}
        set_value_descriptions(doc, {"21": "face", "22": "house"})
        self.assertEqual(doc["attributes"]["value_descriptions"], {"21": "face", "22": "house"})
        self.assertEqual(doc["attributes"]["n_events"], 5)

    def test_creates_attributes_when_missing(self):
        doc: dict = {"zarr_format": 3}
        set_value_descriptions(doc, {"1": "onset"})
        self.assertEqual(doc["attributes"]["value_descriptions"], {"1": "onset"})


class TestCurrentElectrodePositions(unittest.TestCase):
    def test_reads_dict(self):
        doc = {"attributes": {"electrode_positions": {"FP1": [80.0, 26.0, -4.0]}}}
        self.assertEqual(current_electrode_positions(doc), {"FP1": [80.0, 26.0, -4.0]})

    def test_none_when_absent(self):
        self.assertIsNone(current_electrode_positions({"attributes": {"format": "x"}}))
        self.assertIsNone(current_electrode_positions({}))
        self.assertIsNone(current_electrode_positions({"attributes": None}))

    def test_none_when_not_a_dict(self):
        self.assertIsNone(
            current_electrode_positions({"attributes": {"electrode_positions": "oops"}})
        )


class TestSetElectrodePositions(unittest.TestCase):
    def test_adds_all_three_attrs_and_preserves_existing(self):
        doc = {"attributes": {"format": "biosigio-zarr", "channel_groups": ["eeg_250hz"]}}
        positions = {"FP1": [80.0, 26.0, -4.0], "FP2": [-80.0, 26.0, -4.0]}
        set_electrode_positions(doc, positions, "EEGLAB", "mm")
        attrs = doc["attributes"]
        self.assertEqual(attrs["electrode_positions"], positions)
        self.assertEqual(attrs["electrode_coordinate_system"], "EEGLAB")
        self.assertEqual(attrs["electrode_coordinate_units"], "mm")
        self.assertEqual(attrs["channel_groups"], ["eeg_250hz"])

    def test_creates_attributes_when_missing(self):
        doc: dict = {"zarr_format": 3}
        set_electrode_positions(doc, {"Cz": [0.0, 0.0, 88.0]}, "CTF", "cm")
        self.assertIn("electrode_positions", doc["attributes"])
        self.assertEqual(doc["attributes"]["electrode_coordinate_system"], "CTF")
        self.assertEqual(doc["attributes"]["electrode_coordinate_units"], "cm")

    def test_empty_strings_for_absent_coordsystem(self):
        doc: dict = {}
        set_electrode_positions(doc, {"Cz": [0.0, 0.0, 88.0]}, "", "")
        self.assertEqual(doc["attributes"]["electrode_coordinate_system"], "")
        self.assertEqual(doc["attributes"]["electrode_coordinate_units"], "")


class TestPublicDatasetsOnly(unittest.TestCase):
    """`--dataset` names any id, so each one is checked before its index is read."""

    SCRIPT = Path(__file__).resolve().parent / "patch_power_line_frequency.py"

    def run_script(self, status: int, visibility: str) -> tuple[int, str, str]:
        server, _ = serve_catalog(
            lambda did: (status, {"dataset": {"dataset_id": did, "visibility": visibility}})
        )
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "aws.log"
            aws = Path(tmp) / "aws"
            aws.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\nexit 1\n')
            aws.chmod(0o755)
            done = subprocess.run(
                [sys.executable, str(self.SCRIPT), "--dataset", "on000001", "--apply"]
                + ["--api-base", base_url(server)],
                env={**os.environ, "PATH": f"{tmp}{os.pathsep}{os.environ['PATH']}"},
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            return done.returncode, done.stdout, log.read_text() if log.exists() else ""

    def test_a_dataset_that_is_not_public_is_refused_before_s3(self):
        for status, visibility in ((200, "private"), (404, "public")):
            with self.subTest(status=status, visibility=visibility):
                rc, out, aws_calls = self.run_script(status, visibility)
                self.assertEqual(rc, 1, out)
                self.assertIn("on000001: REFUSED", out)
                self.assertEqual(aws_calls, "")

    def test_a_public_dataset_is_read(self):
        rc, out, aws_calls = self.run_script(200, "public")
        self.assertEqual(rc, 0, out)
        self.assertIn("/on000001/zarr/index.json", aws_calls)


if __name__ == "__main__":
    unittest.main()
