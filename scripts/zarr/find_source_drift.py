#!/usr/bin/env python3
"""List served datasets whose published Zarr source commit has drifted from `main`. READ-ONLY.

Every published Zarr index records the commit it was built from
(`zarr_source_commit` on the catalog row). The conversion queue re-converts a
dataset when its version or the engine changes, or when the archive stamps a
requeue request; a push to `main` that changes a recording now stamps one
(the GitHub push webhook, #1803). Before that existed, and whenever a delivery
is lost, a dataset whose `main` moved without a version bump keeps serving
stores built from an older commit, and nothing looks at it again. This tool
measures that drift for every served dataset.

For each public catalog row with a `zarr_source_commit` and a `zarr_status` of
`ready` or `failed` (a dataset that has published an index), it reads the head
of `refs/heads/main` with `git ls-remote`. When the head differs from the source
commit, it fetches the repository's history without file contents (a blobless
bare clone into a temporary directory it always deletes) and classifies the
dataset:

* ``recording_changed``: the converter would rebuild or remove a store for the
  change between the source commit and the head. Decided by
  `generate_zarr.compute_worklist`, the converter's own incremental rule, which
  is built on `discover_primaries` (the raw-only discovery rule) and routes a
  changed companion (`.fdt`, `.eeg`, `.vmrk`) or `_events.tsv` to its
  recording. Imported, never restated: this tool and the converter cannot
  disagree about what a recording is.
* ``metadata_only``: the head moved, but no recording changed (a README, a
  sidecar, `dataset_description.json`). Nothing to rebuild.
* ``source_unreachable``: the source commit is not in the fetched history (the
  history was rewritten), so the published index cannot be reproduced from the
  repository. A requeue converts the dataset in full.
* ``unchecked``: `ls-remote` or the fetch failed, `main` does not exist, or the
  catalog row is unusable. An infrastructure failure is never a verdict.
* ``no_drift``: the head is the source commit.

For ``recording_changed`` and ``source_unreachable`` it prints the exact
`zarr_queue.py requeue` command an operator runs on the conversion host. It
never runs one, and it never writes anywhere but `--out`.

The catalog walk must be complete: a walk that saw only some pages would report
a subset of the archive as if it were all of it, so an incomplete walk prints no
verdict at all and exits 2.

Safety
------
* Reads only: the public catalog (`GET <api-base>/datasets`, paged), and each
  dataset repository with `git ls-remote` and `git clone --bare
  --filter=blob:none --no-checkout`. No token, no S3, no queue access.
* `GIT_TERMINAL_PROMPT=0` on every git call, so a private or missing
  repository fails (``unchecked``) instead of waiting for a password.
* Never run it from CI against production. It is for a maintainer, by hand.

Usage
-----
    python3 scripts/zarr/find_source_drift.py --dataset nm000238
    python3 scripts/zarr/find_source_drift.py --sleep 0.5 --out drift.json

Exit status
-----------
* 3, requeue needed: at least one dataset is ``recording_changed`` or
  ``source_unreachable``, and the report was written. A code of its own, so a
  crash can never be read as "drift found".
* 2, no verdict: the catalog walk was incomplete or failed, a dataset is
  ``unchecked`` (and none needs a requeue), the `--out` report could not be
  written, the arguments were wrong (argparse), or the run crashed (the
  traceback is printed to stderr). Nothing about the archive follows from it.
* 0, clean: every served dataset was checked and none needs a requeue.

Any other code (Python's own 1, a signal) is not this tool's answer either: it
means the interpreter failed before the guard below could run.
"""

from __future__ import annotations

import argparse
import http.client
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate_zarr import (  # type: ignore[import-not-found]
    compute_worklist,
    git_diff_name_status,
    git_ls_files,
    is_commit_sha,
)
from zarr_queue import (  # type: ignore[import-not-found]
    dataset_id_admitted,
    fetch_public_catalog_rows,
)

REPORT_FORMAT = "nemar-zarr-source-drift-report"
REPORT_FORMAT_VERSION = 1
DEFAULT_API_BASE = "https://api.nemar.org"
DEFAULT_GIT_BASE = "https://github.com/nemarDatasets"

# A dataset that has published an index. `pending` has none yet to drift from.
SERVED_STATUSES = ("ready", "failed")

# Report order. The two that need an operator come right after the clean one.
CLASSES = ("no_drift", "recording_changed", "source_unreachable", "metadata_only", "unchecked")
NEEDS_REQUEUE = ("recording_changed", "source_unreachable")

EXIT_CLEAN = 0
EXIT_NO_VERDICT = 2
EXIT_REQUEUE = 3

LS_REMOTE_TIMEOUT_S = 120
CLONE_TIMEOUT_S = 1800
# How many changed recordings a result lists; the count is always complete.
SAMPLE_SIZE = 10


class GitError(Exception):
    """A git command failed or timed out: an infrastructure failure, never a verdict."""


def _git_env() -> dict[str, str]:
    # Fail instead of prompting: a private or missing GitHub repository answers
    # an anonymous request with an authentication challenge.
    return {**os.environ, "GIT_TERMINAL_PROMPT": "0"}


def _git(args: list[str], timeout: int) -> str:
    try:
        done = subprocess.run(
            ["git", *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=_git_env(),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GitError(f"git {args[0]}: {type(exc).__name__}: {exc}") from exc
    if done.returncode != 0:
        detail = (done.stderr or done.stdout).strip().splitlines()
        raise GitError(f"git {args[0]} exited {done.returncode}: {' | '.join(detail[-2:])}")
    return done.stdout


def ls_remote_main(url: str) -> str | None:
    """The commit `refs/heads/main` points at, or None when there is no `main`."""
    out = _git(["ls-remote", url, "refs/heads/main"], LS_REMOTE_TIMEOUT_S)
    for line in out.splitlines():
        sha, _, ref = line.partition("\t")
        if ref == "refs/heads/main" and is_commit_sha(sha):
            return sha
    return None


def fetched_commits(clone_dir: str) -> set[str]:
    """Every commit reachable from a ref of the clone: "the fetched history".

    Membership is read from the commit list rather than asked of the object
    store, because a partial clone answers a question about a missing object by
    fetching it from the remote, and a commit GitHub still holds after a
    history rewrite would then look present although no branch reaches it.
    """
    return set(_git(["-C", clone_dir, "rev-list", "--all"], CLONE_TIMEOUT_S).split())


def requeue_command(dataset_id: str, zarr_status: str) -> str:
    """What an operator runs on the conversion host. Printed, never executed.

    A `ready` dataset's queue row is `done`, which `requeue` reaches only when
    asked by name; a `failed` one is `failed` or `data_failed`, which `--status
    all` covers. Either way the next drain re-converts it: incrementally from
    the published source commit, or in full when that commit is unreachable.
    """
    status = "done" if zarr_status == "ready" else "all"
    return (
        f"python3 scripts/zarr/zarr_queue.py --db <queue db> requeue --status {status}"
        f" --dataset {dataset_id} --execute"
    )


def classify_dataset(dataset_id: str, source: str, zarr_status: str, git_base: str) -> dict:
    """One dataset's verdict. Every git failure is ``unchecked``, never a class."""
    result: dict = {
        "dataset_id": dataset_id,
        "zarr_status": zarr_status,
        "source_commit": source,
        "head_commit": None,
    }
    url = f"{git_base.rstrip('/')}/{dataset_id}"
    try:
        head = ls_remote_main(url)
    except GitError as exc:
        return {**result, "class": "unchecked", "reason": f"ls-remote failed: {exc}"}
    if head is None:
        return {**result, "class": "unchecked", "reason": "the repository has no main branch"}
    result["head_commit"] = head
    if head == source:
        return {**result, "class": "no_drift"}

    try:
        work = tempfile.mkdtemp(prefix=f"nemar-source-drift-{dataset_id}-")
    except OSError as exc:
        # A full or unwritable temporary directory is the host's failure, not the
        # dataset's: no verdict.
        return {**result, "class": "unchecked", "reason": f"temporary directory failed: {exc}"}
    try:
        clone = os.path.join(work, "repo.git")
        try:
            _git(
                ["clone", "--quiet", "--bare", "--filter=blob:none", "--no-checkout", url, clone],
                CLONE_TIMEOUT_S,
            )
            history = fetched_commits(clone)
        except GitError as exc:
            return {**result, "class": "unchecked", "reason": f"fetch failed: {exc}"}
        if head not in history:
            # `main` was rewritten between the ls-remote and the clone. A head that
            # only moved forward is still in the history and is compared as read;
            # one that was force-pushed away cannot be, and guessing is no verdict.
            return {
                **result,
                "class": "unchecked",
                "reason": "main was rewritten during the check",
            }
        if source not in history:
            return {
                **result,
                "class": "source_unreachable",
                "requeue": requeue_command(dataset_id, zarr_status),
            }
        try:
            diff = git_diff_name_status(clone, source, head)
            convert, remove = compute_worklist(git_ls_files(clone, head), diff, full=False)
        except (subprocess.CalledProcessError, OSError, RuntimeError) as exc:
            return {**result, "class": "unchecked", "reason": f"diff failed: {exc}"}
        result["changed_paths"] = len(diff)
        if not convert and not remove:
            return {**result, "class": "metadata_only"}
        return {
            **result,
            "class": "recording_changed",
            "recordings_to_convert": len(convert),
            "stores_to_remove": len(remove),
            "sample": sorted(convert)[:SAMPLE_SIZE] + sorted(remove)[:SAMPLE_SIZE],
            "requeue": requeue_command(dataset_id, zarr_status),
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def served_rows(rows: list[dict]) -> dict[str, dict]:
    """Catalog rows that have published an index the queue could rebuild, by id."""
    out: dict[str, dict] = {}
    for row in rows:
        dataset_id = str(row.get("dataset_id") or "")
        if not dataset_id_admitted(dataset_id):
            continue
        if row.get("zarr_status") in SERVED_STATUSES and row.get("zarr_source_commit"):
            out[dataset_id] = row
    return out


def summarize(results: list[dict], catalog_complete: bool) -> dict:
    counts = Counter(r["class"] for r in results)
    return {"catalog_complete": catalog_complete, **{c: counts.get(c, 0) for c in CLASSES}}


def exit_status(summary: dict) -> int:
    if any(summary[c] for c in NEEDS_REQUEUE):
        return EXIT_REQUEUE
    if summary["unchecked"] or not summary["catalog_complete"]:
        return EXIT_NO_VERDICT
    return EXIT_CLEAN


def check(rows: dict[str, dict], wanted: list[str] | None, git_base: str, sleep: float) -> list:
    ids = wanted if wanted is not None else sorted(rows)
    results = []
    for i, dataset_id in enumerate(ids):
        if i and sleep:
            time.sleep(sleep)
        row = rows.get(dataset_id)
        if row is None:
            results.append(
                {
                    "dataset_id": dataset_id,
                    "class": "unchecked",
                    "reason": "not a served public dataset with a published source commit",
                }
            )
        elif not is_commit_sha(row["zarr_source_commit"]):
            results.append(
                {
                    "dataset_id": dataset_id,
                    "class": "unchecked",
                    "reason": f"zarr_source_commit is not a commit: {row['zarr_source_commit']!r}",
                }
            )
        else:
            try:
                result = classify_dataset(
                    dataset_id, row["zarr_source_commit"], str(row["zarr_status"]), git_base
                )
            except Exception as exc:  # noqa: BLE001 -- any classifier failure is no verdict, as in zarr_queue's drift pass
                result = {
                    "dataset_id": dataset_id,
                    "zarr_status": str(row["zarr_status"]),
                    "source_commit": row["zarr_source_commit"],
                    "head_commit": None,
                    "class": "unchecked",
                    "reason": f"the check failed: {type(exc).__name__}",
                }
            results.append(result)
        print(f"{dataset_id}: {results[-1]['class']}", file=sys.stderr, flush=True)
    return results


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="List served datasets whose published Zarr source commit has drifted "
        "from main (read-only; prints requeue commands, never runs them)."
    )
    ap.add_argument("--api-base", default=DEFAULT_API_BASE, help="the public catalog")
    ap.add_argument(
        "--git-base",
        default=DEFAULT_GIT_BASE,
        help="dataset repositories live at <git-base>/<dataset id>",
    )
    ap.add_argument("--dataset", action="append", help="check just this dataset; repeatable")
    ap.add_argument("--sleep", type=float, default=0.0, help="pause between datasets (s)")
    ap.add_argument("--out", help="write the JSON report here")
    args = ap.parse_args(argv)
    if not math.isfinite(args.sleep) or args.sleep < 0:
        ap.error("--sleep must be a finite number >= 0")
    wanted = list(dict.fromkeys(args.dataset)) if args.dataset else None
    for dataset_id in wanted or []:
        if not dataset_id_admitted(dataset_id):
            ap.error(f"not an nm/on dataset id: {dataset_id!r}")

    catalog_error: str | None = None
    try:
        rows, complete = fetch_public_catalog_rows(args.api_base)
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException) as exc:
        rows, complete = [], False
        catalog_error = f"{type(exc).__name__}: {exc}"

    report: dict = {
        "format": REPORT_FORMAT,
        "format_version": REPORT_FORMAT_VERSION,
        "generated_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "api_base": args.api_base,
        "git_base": args.git_base,
    }
    if not complete:
        # No verdict from a partial catalog: a dataset missing from the walk is
        # not a dataset without drift.
        why = catalog_error or "the catalog walk did not see every page"
        print(f"catalog incomplete ({why}); no dataset was checked", flush=True)
        report.update(catalog_error=why, datasets=[], summary=summarize([], False))
        _write(args.out, report)
        return EXIT_NO_VERDICT

    served = served_rows(rows)
    results = check(served, wanted, args.git_base, args.sleep)
    summary = summarize(results, True)
    report.update(datasets=results, summary=summary)

    print(f"catalog complete: {len(served)} served datasets with a source commit")
    print(f"checked: {len(results)}")
    for cls in CLASSES:
        print(f"  {cls}: {summary[cls]}")
    to_requeue = [r for r in results if r["class"] in NEEDS_REQUEUE]
    if to_requeue:
        print("requeue on the conversion host (this tool never runs these):")
        for r in to_requeue:
            print(f"  # {r['dataset_id']} {r['class']}")
            print(f"  {r['requeue']}")
    for r in results:
        if r["class"] == "unchecked":
            print(f"unchecked {r['dataset_id']}: {r['reason']}")
    if not _write(args.out, report):
        # The operator asked for the report and did not get it, so the run did not
        # deliver its verdict, whatever the screen above says.
        return EXIT_NO_VERDICT
    return exit_status(summary)


def _write(path: str | None, report: dict) -> bool:
    """Write the JSON report to `path`, if one was asked for; False when that failed."""
    if not path:
        return True
    try:
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(report, indent=2) + "\n")
    except OSError as exc:
        print(f"could not write the report to {path}: {exc}; no verdict", file=sys.stderr)
        return False
    return True


def cli(argv: list[str] | None = None) -> int:
    """`main`, with a crash turned into the no-verdict code instead of Python's 1.

    An uncaught exception would otherwise exit 1, which an operator (or a
    script) could not tell apart from a verdict. argparse's SystemExit passes
    through: it already exits 2.
    """
    try:
        return main(argv)
    except Exception:  # noqa: BLE001 - any crash becomes the no-verdict code, with its traceback
        traceback.print_exc()
        print("find_source_drift crashed; no verdict", file=sys.stderr, flush=True)
        return EXIT_NO_VERDICT


if __name__ == "__main__":
    sys.exit(cli())
