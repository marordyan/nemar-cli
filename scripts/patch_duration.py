#!/usr/bin/env python3
"""Tier-2: fill records.json `recording_duration` via a biosigIO full read.

Best-effort enrichment that runs AFTER emit_records.py + neuroschema validation
and BEFORE the S3 upload, patching records.json in place. For each record whose
`signal_summary.recording_duration` is null (the BIDS sidecar lacked
`RecordingDuration` -- the Tier-1 git-walk could not resolve it), download the
primary recording from S3 (git-annex object) and open it with biosigIO to read
the duration. Mirrors the idempotent best-effort shape of
scripts/zarr/patch_power_line_frequency.py.

PRINCIPLE (load-bearing): biosigIO is the single format authority. This script
does NO format-specific parsing -- it resolves the file (git-annex/S3, stable
plumbing, not format logic) and hands the bytes to biosigIO. Support for new or
odd formats (CTF .ds, KIT, .snirf) is added by a biosigIO *importer*, never by a
NEMAR-side parser. Recordings biosigIO cannot read stay recording_duration:null
(graceful degradation).

Idempotent + best-effort: any per-file failure (unreadable, biosigIO ImportError,
unsupported format) emits a ::warning:: and leaves the duration null; the run
never fails. Re-running re-fills the same nulls deterministically.

Usage:
    patch_duration.py --records-path /tmp/out/records.json \\
        --dataset-id nm099999 --version 1.0.0 --repo-dir /tmp/repo \\
        --storage-root nm099999/

--storage-root is where the dataset is stored, as the Worker's
GET /webhooks/storage-location/<id> answered: `<id>/` or `prepublish/<id>/`. It is
never assumed. Any other value is a usage error (exit 2), the one failure here that is
not best-effort. Without the option nothing is read and every null stays null: the
caller (nemarDatasets/.github generate-records.yml) runs this file from `main`, so for
a short time after a release it does not pass the option yet.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import sys
import tempfile
from pathlib import Path

# Reuse the canonical NEMAR path -> annex-key -> S3 download from the Zarr
# converter. generate_zarr.py's top-level imports are stdlib (biosigio/zarr are
# lazy, inside functions) and it has a __main__ guard, so importing it is cheap
# and side-effect-free. materialize_recording also pulls same-stem siblings
# (e.g. a BrainVision .vhdr's .eeg/.vmrk), which biosigIO needs to open them.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "zarr"))
import generate_zarr  # noqa: E402


def list_head_files(repo_dir: str, tag: str) -> set[str]:
    """All tracked paths at the tag (the corpus materialize_recording resolves
    siblings against)."""
    out = generate_zarr._run(["git", "-C", repo_dir, "ls-tree", "-r", "--name-only", tag])
    return {line.strip() for line in out.splitlines() if line.strip()}


def read_duration(
    *,
    repo_dir: str,
    bucket: str,
    storage_root: str,
    relpath: str,
    head_files: set[str],
    tag: str,
) -> tuple[float, int]:
    """biosigIO full read of one recording -> (recording_duration_s, n_samples).

    Downloads the primary (+ same-stem siblings) into a temp dir via the Zarr
    converter's materialize_recording, then hands the local path to biosigIO.
    Raises on any failure (the caller turns that into a warning + null). NO
    format-specific parsing -- biosigIO owns all format knowledge.
    """
    from biosigio import Recording  # lazy: only imported when a gap needs filling

    work = tempfile.mkdtemp(prefix="rec-dur-")
    try:
        primary_local, _events, _key = generate_zarr.materialize_recording(
            repo_dir, bucket, storage_root, relpath, head_files, tag, work
        )
        # The Zarr converter's BrainVision policy (generate_zarr.convert_recording): a
        # multiplexed file that ends in a partial frame and declares no positive
        # `DataPoints` count is read as its whole frames, so the duration counts the
        # same frames the converter stores. biosigIO ignores the flag for every other
        # format, and still refuses a cut vectorized file.
        rec = Recording.from_file(primary_local, allow_partial_frame=True)
        dur = float(rec.get_duration())
        nsamp = int(rec.get_n_samples())
        if not math.isfinite(dur) or dur <= 0:
            # A non-finite / non-positive duration would serialize as
            # spec-violating JSON (json.dumps emits NaN/Infinity, which strict
            # parsers like JS JSON.parse reject). Treat it as a read failure so
            # the caller leaves recording_duration null (best-effort).
            raise ValueError(f"biosigIO returned a non-finite/non-positive duration: {dur!r}")
        return dur, nsamp
    finally:
        shutil.rmtree(work, ignore_errors=True)


def patch_records(
    records: list[dict],
    *,
    repo_dir: str,
    bucket: str,
    storage_root: str,
    version: str,
) -> tuple[int, int]:
    """Fill null recording_duration (and null ntimes) in place via biosigIO.

    Returns (filled, gaps). A record is a "gap" when its signal_summary exists
    and recording_duration is None. Already-resolved durations are never
    touched (idempotent). ntimes is only set when it too is null, so a Tier-1
    ntimes is preserved.
    """
    bare = version.lstrip("v")
    tag = f"v{bare}"
    gaps = [
        r
        for r in records
        if isinstance(r.get("signal_summary"), dict)
        and r["signal_summary"].get("recording_duration") is None
    ]
    if not gaps:
        print("[patch_duration] no null-duration records; nothing to do", flush=True)
        return 0, 0

    head_files = list_head_files(repo_dir, tag)
    filled = 0
    for rec in gaps:
        relpath = rec.get("bids_relpath")
        if not isinstance(relpath, str) or not relpath:
            print(
                "::warning::[patch_duration] record missing bids_relpath; skipping",
                file=sys.stderr,
                flush=True,
            )
            continue
        try:
            dur, nsamp = read_duration(
                repo_dir=repo_dir,
                bucket=bucket,
                storage_root=storage_root,
                relpath=relpath,
                head_files=head_files,
                tag=tag,
            )
        except Exception as e:  # noqa: BLE001 - best-effort by design
            print(
                f"::warning::[patch_duration] {relpath}: biosigIO read failed, leaving "
                f"recording_duration null ({type(e).__name__}: {e})",
                file=sys.stderr,
                flush=True,
            )
            continue
        ss = rec["signal_summary"]
        ss["recording_duration"] = dur
        if ss.get("ntimes") is None:
            ss["ntimes"] = nsamp
        filled += 1

    return filled, len(gaps)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Tier-2: fill records.json recording_duration via a biosigIO full read.",
    )
    p.add_argument("--records-path", required=True, help="path to records.json (patched in place)")
    p.add_argument("--dataset-id", required=True)
    p.add_argument("--version", required=True, help="X.Y.Z or vX.Y.Z; tag is v<X.Y.Z>")
    p.add_argument("--repo-dir", required=True, help="path to the already-cloned dataset repo")
    p.add_argument(
        "--bucket",
        default=os.environ.get("S3_BUCKET", "nemar"),
        help="S3 bucket holding <storage root>objects/<annexKey> (default: $S3_BUCKET or 'nemar')",
    )
    p.add_argument(
        "--storage-root",
        help="where the dataset is stored: <id>/ or prepublish/<id>/ (without it, nothing is read)",
    )
    args = p.parse_args(argv)
    if args.storage_root is not None and args.storage_root not in (f"{args.dataset_id}/", f"prepublish/{args.dataset_id}/"):
        p.error(f"--storage-root is not a storage root of {args.dataset_id}")
    return args


def main(argv: list[str] | None = None) -> int:
    # Best-effort end to end: Tier-2 is optional enrichment, so even a
    # malformed/unwritable records.json degrades to "leave it as-is" + a
    # warning rather than failing the publish. (The neuroschema validation
    # step runs immediately before this, so a valid JSON array is the norm.)
    args = parse_args(argv)
    if args.storage_root is None:
        print(
            "::warning::[patch_duration] no --storage-root, so where the recordings are is unknown; "
            "skipping Tier-2",
            file=sys.stderr,
            flush=True,
        )
        return 0
    records_path = Path(args.records_path)
    try:
        records = json.loads(records_path.read_text())
    except Exception as e:  # noqa: BLE001 - best-effort
        print(
            f"::warning::[patch_duration] could not read {records_path} ({e}); skipping Tier-2",
            file=sys.stderr,
            flush=True,
        )
        return 0
    if not isinstance(records, list):
        print(
            "::warning::[patch_duration] records.json is not a JSON array; skipping Tier-2",
            file=sys.stderr,
            flush=True,
        )
        return 0

    filled, gaps = patch_records(
        records,
        repo_dir=args.repo_dir,
        bucket=args.bucket,
        storage_root=args.storage_root,
        version=args.version,
    )
    try:
        records_path.write_text(json.dumps(records, indent=2))
    except Exception as e:  # noqa: BLE001 - best-effort
        print(
            f"::warning::[patch_duration] could not write {records_path} ({e}); Tier-2 changes lost",
            file=sys.stderr,
            flush=True,
        )
        return 0

    print(
        f"[patch_duration] dataset={args.dataset_id} version={args.version.lstrip('v')} "
        f"gaps={gaps} filled={filled} still_null={gaps - filled}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
