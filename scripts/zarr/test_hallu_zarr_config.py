#!/usr/bin/env python3
"""Tests for hallu-zarr.sh's --test / --print-config config resolution
(nemarOrg/nemar-cli#1180, epic #1181 phase 3).

Real execution of the actual script via `bash hallu-zarr.sh ...` in a
subprocess, no mocks: every assertion here is against the script's real
stdout/stderr/exit code, run against a temp HOME/ZARR_BASE so nothing touches
a real Hallu deployment or the repo's own working tree. Covers:

- `--test` resolves every documented default (API_BASE, TEST_API_URL,
  S3_BUCKET, ZARR_AWS_PROFILE, ZARR_STATE_DIR, ZARR_WORK_DIR, ZARR_JOBS) only when the variable is otherwise unset. TEST_API_URL steers
  the separate `nemar` CLI binary that convert_dataset() shells out to for
  the metadata clone -- it has its own API-base resolution independent of
  API_BASE (src/lib/api/client.ts getApiUrl()), missed by issue #1180's
  env-var inventory and found live against xx099905 during this phase's
  verification (see hallu-zarr.sh's pre-pass comment).
- Plain (non-`--test`) `--print-config` still resolves the production
  defaults -- `--test` must not leak into the untested path.
- The test-mode guard rails: each of six prod values (S3_BUCKET, API_BASE,
  TEST_API_URL, AWS_PROFILE via ZARR_AWS_PROFILE, STATE_DIR via
  ZARR_STATE_DIR, WORK_DIR via ZARR_WORK_DIR) exported alongside `--test` is
  refused with a non-zero exit and a message naming the offending value, and
  produces no stdout config dump. The STATE_DIR/WORK_DIR checks are
  normalized (trailing slash, doubled slash) and the API_BASE/TEST_API_URL
  checks are case-insensitive and host-based (scheme, port, path, and a
  trailing DNS root dot do not matter; `api-test.nemar.org` is never
  mistaken for prod) -- each covered by a dedicated variant below, not just
  the bare-string case.
- The guard rails key off the raw pre-pass scan of argv (TEST_PREPASS_SEEN),
  not the arg parser's derived TEST_MODE, so a value-taking flag that used to
  swallow `--test` as its own value (`--dataset --test`, `--limit --test`)
  cannot silently suppress them. Both flags now also refuse a value starting
  with `--` outright, the same way `--requeue` already does.
- A plain prod run (no `--test`) explicitly unsets an ambient `TEST_API_URL`
  left over from an earlier `--test` session, so the `nemar` CLI can never
  depend on stale shell state during a real prod conversion.
- Every resolved config value `--print-config` prints, including the
  operation flags (ONLY_DATASET, LIMIT, REQUEUE, BACKFILL_DIR_FORMATS,
  PREVIEW_ENGINE_BUMP, EXECUTE) alongside the environment-derived ones, and
  in every documented flag order/combination.
- The eight `--test`-defaulted variables really are `export`ed (visible to a
  child process, e.g. the `nemar` CLI binary), not merely shell-local.
- A `.zarr-secrets.env` placed under the TEST state dir (not the prod one)
  flips `NEMAR_WEBHOOK_TOKEN` to `present` in `--print-config`.
- An explicit override (ZARR_JOBS=2) still wins over the `--test` default.
- `--print-config` (with or without `--test`) creates no files under
  ZARR_BASE -- it must exit before `mkdir -p "$WORK_DIR" "$STATE_DIR"`.
- The script refuses to run under bash < 4 (asserted right after
  `set -uo pipefail`): the host guards' `${var,,}` lowercasing is a bash
  4.0+ expansion, and under bash 3.2 (macOS's stock /bin/bash) it is a "bad
  substitution" that makes `_is_prod_api_host` return non-zero -- silently
  turning every host guard into an "allow" rather than a "refuse". Skipped
  unless /bin/bash itself reports major version 3.

Run:
    cd scripts/zarr && uv run --with pytest pytest test_hallu_zarr_config.py
    uv run --with pytest pytest scripts/zarr/test_hallu_zarr_config.py
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from catalog_standin import (  # type: ignore[import-not-found]  # noqa: E402
    base_url,
    serve_catalog,
)
from catalog_standin import public_catalog as public_api  # noqa: E402

SCRIPT = Path(__file__).resolve().parent / "hallu-zarr.sh"


def base_env(zarr_base: Path, home: Path) -> dict[str, str]:
    """A minimal, isolated environment: only what bash/date/etc need to run,
    plus HOME/ZARR_BASE pointed at the test's temp dirs. Built from scratch
    rather than inheriting os.environ, so a developer's real shell (a
    lingering API_BASE, an already-sourced .zarr-secrets.env) can never leak
    into what is supposed to be an isolated run.
    """
    return {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "ZARR_BASE": str(zarr_base),
    }


def run_script(
    args: list[str],
    zarr_base: Path,
    home: Path,
    extra_env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = base_env(zarr_base, home)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        ["bash", str(SCRIPT), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def parse_config(stdout: str) -> dict[str, str]:
    """--print-config prints one KEY=value per line."""
    out: dict[str, str] = {}
    for line in stdout.splitlines():
        if not line or "=" not in line:
            continue
        key, _, value = line.partition("=")
        out[key] = value
    return out


def tree_entries(root: Path) -> list[Path]:
    """Everything under root, recursively -- used to assert --print-config
    left no trace. root itself (created by the tmp_path fixture, not the
    script) does not count.
    """
    if not root.exists():
        return []
    return list(root.rglob("*"))


def _bin_bash_major_version() -> int | None:
    """The major version of /bin/bash, or None if it can't be determined
    (missing, or output that doesn't parse as an integer). Used to gate the
    bash-3.2 compatibility test below: it should actually run where
    /bin/bash is old (stock macOS) and skip everywhere else, rather than
    hardcoding a path-dependent assumption about what /bin/bash is.
    """
    bash_path = "/bin/bash"
    if not Path(bash_path).exists():
        return None
    try:
        proc = subprocess.run(
            [bash_path, "-c", 'echo "${BASH_VERSINFO[0]}"'],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except OSError:
        return None
    value = proc.stdout.strip()
    return int(value) if value.isdigit() else None


@pytest.fixture
def dirs(tmp_path: Path) -> tuple[Path, Path]:
    zarr_base = tmp_path / "zarr-base"
    home = tmp_path / "home"
    zarr_base.mkdir()
    home.mkdir()
    return zarr_base, home


def test_test_mode_print_config_defaults(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(["--test", "--print-config"], zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)

    state_dir = f"{zarr_base}/zarr-state-test"
    work_dir = f"{zarr_base}/zarr-scratch-test"

    assert cfg["TEST_MODE"] == "1"
    # The staging catalog is the xx0999NN exemplar fleet, which reconcile's
    # production id filter rejects; --test must pass --accept-exemplars or the
    # nightly run reports `rejected=7` and converts nothing (seen 2026-09-03).
    assert cfg["ACCEPT_EXEMPLARS"] == "1"
    assert cfg["API_BASE"] == "https://api-test.nemar.org"
    # The `nemar` CLI (shelled out to for the metadata clone) resolves its own
    # API base independently of API_BASE -- see the pre-pass comment in
    # hallu-zarr.sh. TEST_API_URL is that CLI's hook, and --test must set it.
    assert cfg["TEST_API_URL"] == "https://api-test.nemar.org"
    assert cfg["CALLBACK_URL"] == "https://api-test.nemar.org/webhooks/zarr-ready"
    # The base the test instance's index.json advertises as `contract_base` and
    # each store's `nemar.contract_url` (#1059/#1064). It is a SEPARATE default
    # from S3_BUCKET on purpose -- the contract URL is the one clients may
    # hardcode, so it must not be derivable from wherever the bytes happen to
    # sit -- which also means --test has to steer it explicitly or a test index
    # would publish the production host.
    assert cfg["CONTRACT_BASE"] == "https://zarr-test.nemar.org"
    # The biosigIO floor the node will install. Printed because it is the one
    # config value that decides what the CONVERSION does rather than where it
    # goes: below 1.2.7 the streaming and in-memory paths disagree about
    # channels.tsv units, which is what gates the engine bump, and below 1.2.8
    # the streaming export rewrites every shard once per channel (#1483), and
    # below 1.2.9 real EEGLAB v7.3 and BrainVision files fail to convert and
    # EDF files that repeat a channel label lose channels, and below 1.2.10 a
    # channels.tsv row that differs from its channel only in case is not
    # applied, and below 1.2.11 no writer can leave subject information out of
    # a store (#1626), and below 1.2.12 a streamed EDF/BDF refusal is a bare
    # OSError and a recording with a late first onset is refused, and below
    # 1.2.13 a BrainVision data file cut short is read with its tail dropped, and
    # below 1.2.14 an EDF+D/BDF+D file with gaps between its records is read onto
    # a time axis that is shifted after each gap.
    # The upper bound is a cap, not a floor, raised deliberately per biosigIO
    # release (requirements.txt).
    assert cfg["BIOSIGIO_SPEC"] == "biosigio[zarr,meg,mef3,hdf5]>=1.2.14,<1.2.15"
    assert cfg["S3_BUCKET"] == "nemar-dev"
    assert cfg["AWS_PROFILE"] == "nemar-zarr-dev"
    assert cfg["STATE_DIR"] == state_dir
    assert cfg["WORK_DIR"] == work_dir
    # --test's pre-pass defaults BOTH ZARR_STATE_DIR and ZARR_WORK_DIR onto a
    # dedicated *-test tree, so they are overridden together -- the sweep
    # guard (#1121) must keep sweeping here, not just at the untouched
    # production defaults.
    assert cfg["SWEEP_SCRATCH"] == "1"
    # No branch default any more: --test deploys signed `deploy-dev/` tags under the
    # production anchor (ADR "The processing host deploys only owner-signed tags").
    assert cfg["DRIVER_REF"] == ""
    assert cfg["DEPLOY_TAG_PREFIX"] == "deploy-dev/"
    assert cfg["ZARR_TRUST_FILE"] == f"{home}/.config/nemar/zarr-deploy-allowed-signers"
    assert cfg["DEPLOYED_FILE"] == f"{state_dir}/.zarr-deployed"
    assert cfg["JOBS"] == "4"
    assert cfg["DRIVER_REPO"] == f"{state_dir}/nemar-cli"
    assert cfg["VENV_DIR"] == f"{state_dir}/.zarr-venv"
    assert cfg["QUEUE_DB"] == f"{state_dir}/zarr-queue.db"
    assert cfg["LOG_FILE"] == f"{state_dir}/.nm-zarr.log"
    assert cfg["LOCK_FILE"] == f"{state_dir}/.nm-zarr.lock"
    assert cfg["ENGINE_ACK_FILE"] == f"{state_dir}/.zarr-engine-bump-ack"
    assert cfg["ENGINE_REQUEUE_LIMIT"] == "25"
    assert cfg["AWS_REGION"] == "us-east-2"
    # No secrets file exists under the temp HOME/ZARR_BASE, so the token must
    # report absent -- and never its value, since none was ever provided.
    assert cfg["NEMAR_WEBHOOK_TOKEN"] == "absent"
    # The operation flags print-config also reports, at their untouched
    # defaults for a bare `--test --print-config`.
    assert cfg["ONLY_DATASET"] == ""
    assert cfg["LIMIT"] == "0"
    assert cfg["REQUEUE"] == ""
    assert cfg["BACKFILL_DIR_FORMATS"] == "0"
    assert cfg["PREVIEW_ENGINE_BUMP"] == "0"
    assert cfg["EXECUTE"] == "0"


def test_the_biosigio_fallback_floor_matches_requirements_txt() -> None:
    """`BIOSIGIO_SPEC` is a FALLBACK for a clone that predates
    scripts/zarr/requirements.txt, which is the real pin -- so the two are two
    copies of one number, and the failure mode is silent: a node on the fallback
    would install a version the converter's code assumes it is above. Compared
    here rather than trusted, since nothing else reads both files.
    """
    root = SCRIPT.parent
    spec = None
    for line in (root / "hallu-zarr.sh").read_text().splitlines():
        if line.startswith("BIOSIGIO_SPEC="):
            spec = line.split(":-", 1)[1].rstrip('}"')
            break
    assert spec, "BIOSIGIO_SPEC default not found in hallu-zarr.sh"
    pinned = [
        ln.strip()
        for ln in (root / "requirements.txt").read_text().splitlines()
        if ln.strip().startswith("biosigio[")
    ]
    assert pinned == [spec], f"fallback {spec!r} != requirements.txt {pinned!r}"


def test_print_config_without_test_uses_prod_defaults(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(["--print-config"], zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)

    assert cfg["TEST_MODE"] == "0"
    assert cfg["API_BASE"] == "https://api.nemar.org"
    assert cfg["TEST_API_URL"] == ""
    assert cfg["CALLBACK_URL"] == "https://api.nemar.org/webhooks/zarr-ready"
    assert cfg["CONTRACT_BASE"] == "https://zarr.nemar.org"
    assert cfg["BIOSIGIO_SPEC"] == "biosigio[zarr,meg,mef3,hdf5]>=1.2.14,<1.2.15"
    assert cfg["S3_BUCKET"] == "nemar"
    assert cfg["AWS_PROFILE"] == "nemar-zarr"
    assert cfg["STATE_DIR"] == f"{zarr_base}/zarr-state"
    assert cfg["WORK_DIR"] == f"{zarr_base}/zarr-scratch"
    # Neither ZARR_STATE_DIR nor ZARR_WORK_DIR is overridden here -- both sit
    # at their ZARR_BASE-relative defaults, so the #1121 sweep guard must
    # leave sweeping on.
    assert cfg["SWEEP_SCRATCH"] == "1"
    # A production run follows no branch: it deploys the newest signed `deploy/` tag.
    assert cfg["DRIVER_REF"] == ""
    assert cfg["DEPLOY_UNVERIFIED"] == "0"
    assert cfg["DEPLOY_TAG_PREFIX"] == "deploy/"
    assert cfg["ZARR_TRUST_FILE"] == f"{home}/.config/nemar/zarr-deploy-allowed-signers"
    assert cfg["DRIVER_URL"] == "https://github.com/nemarOrg/nemar-cli"
    # JOBS falls back to `nproc`, which varies by runner; just confirm it
    # resolved to a positive integer rather than being empty/non-numeric.
    assert cfg["JOBS"].isdigit() and int(cfg["JOBS"]) > 0
    # Worker anonymous-memory bounds (on004789's RLIMIT_DATA trips, biosigio#129).
    assert cfg["ZARR_ASYNC__CONCURRENCY"] == "3"
    assert cfg["MALLOC_ARENA_MAX"] == "2"
    assert cfg["ONLY_DATASET"] == ""
    assert cfg["LIMIT"] == "0"
    assert cfg["REQUEUE"] == ""
    assert cfg["BACKFILL_DIR_FORMATS"] == "0"
    assert cfg["PREVIEW_ENGINE_BUMP"] == "0"
    assert cfg["EXECUTE"] == "0"


def test_sweep_scratch_off_when_only_state_dir_overridden(
    dirs: tuple[Path, Path],
) -> None:
    """#1121: a second deployment that overrides ZARR_STATE_DIR but leaves
    ZARR_WORK_DIR at the shared default holds its own lock (under its own
    STATE_DIR) while sharing WORK_DIR with whatever else uses the default --
    so that lock proves nothing about who owns files under WORK_DIR. The
    sweep must refuse rather than delete another deployment's in-flight
    scratch.
    """
    zarr_base, home = dirs
    proc = run_script(
        ["--print-config"],
        zarr_base,
        home,
        extra_env={"ZARR_STATE_DIR": str(zarr_base / "custom-state")},
    )

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["STATE_DIR"] == str(zarr_base / "custom-state")
    assert cfg["WORK_DIR"] == f"{zarr_base}/zarr-scratch"
    assert cfg["SWEEP_SCRATCH"] == "0"


def test_sweep_scratch_off_when_only_work_dir_overridden(
    dirs: tuple[Path, Path],
) -> None:
    """Symmetric case: ZARR_WORK_DIR overridden alone, ZARR_STATE_DIR (and
    therefore the lock) left at the shared default -- the mirror image of
    the deployment shape that destroyed an in-flight on007808 recording.
    """
    zarr_base, home = dirs
    proc = run_script(
        ["--print-config"],
        zarr_base,
        home,
        extra_env={"ZARR_WORK_DIR": str(zarr_base / "custom-scratch")},
    )

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["WORK_DIR"] == str(zarr_base / "custom-scratch")
    assert cfg["STATE_DIR"] == f"{zarr_base}/zarr-state"
    assert cfg["SWEEP_SCRATCH"] == "0"


@pytest.mark.parametrize(
    ("extra_env", "needle"),
    [
        ({"S3_BUCKET": "nemar"}, "S3_BUCKET=nemar"),
        ({"API_BASE": "https://api.nemar.org"}, "API_BASE=https://api.nemar.org"),
        # Case-insensitive, host-based match: scheme/case/trailing-slash/port
        # must not let a prod host slip past the guard.
        ({"API_BASE": "https://API.NEMAR.ORG"}, "API_BASE=https://API.NEMAR.ORG"),
        (
            {"API_BASE": "http://api.nemar.org/"},
            "API_BASE=http://api.nemar.org/",
        ),
        (
            {"API_BASE": "https://api.nemar.org:8443"},
            "API_BASE=https://api.nemar.org:8443",
        ),
        # Trailing DNS root dot: "api.nemar.org." is DNS-identical to
        # "api.nemar.org" (an absolute FQDN), so a naive string comparison
        # that doesn't strip it would let this slip past as a "different"
        # host while it resolves to production.
        (
            {"API_BASE": "https://api.nemar.org./"},
            "API_BASE=https://api.nemar.org./",
        ),
        (
            {"TEST_API_URL": "https://api.nemar.org"},
            "TEST_API_URL=https://api.nemar.org",
        ),
        (
            {"TEST_API_URL": "https://API.NEMAR.ORG/"},
            "TEST_API_URL=https://API.NEMAR.ORG/",
        ),
        (
            {"TEST_API_URL": "https://API.NEMAR.ORG.:443/"},
            "TEST_API_URL=https://API.NEMAR.ORG.:443/",
        ),
        ({"ZARR_AWS_PROFILE": "nemar-zarr"}, "AWS_PROFILE=nemar-zarr"),
        (
            {"ZARR_STATE_DIR": "/mnt/local/zarr-state"},
            "STATE_DIR=/mnt/local/zarr-state",
        ),
        # Normalized: a trailing slash or a doubled slash must not let the
        # prod state dir slip past a bare string-equality check.
        (
            {"ZARR_STATE_DIR": "/mnt/local/zarr-state/"},
            "STATE_DIR=/mnt/local/zarr-state/",
        ),
        (
            {"ZARR_STATE_DIR": "/mnt/local//zarr-state"},
            "STATE_DIR=/mnt/local//zarr-state",
        ),
        # WORK_DIR was not guarded at all before this round -- same
        # normalization applies to it as to STATE_DIR.
        (
            {"ZARR_WORK_DIR": "/mnt/local/zarr-scratch"},
            "WORK_DIR=/mnt/local/zarr-scratch",
        ),
        (
            {"ZARR_WORK_DIR": "/mnt/local/zarr-scratch/"},
            "WORK_DIR=/mnt/local/zarr-scratch/",
        ),
    ],
    ids=[
        "s3-bucket",
        "api-base",
        "api-base-uppercase",
        "api-base-http-trailing-slash",
        "api-base-port",
        "api-base-dns-root-dot",
        "test-api-url",
        "test-api-url-uppercase-trailing-slash",
        "test-api-url-uppercase-dns-root-dot-port",
        "aws-profile",
        "state-dir",
        "state-dir-trailing-slash",
        "state-dir-double-slash",
        "work-dir",
        "work-dir-trailing-slash",
    ],
)
def test_guard_rail_refuses_prod_value_with_test(
    dirs: tuple[Path, Path], extra_env: dict[str, str], needle: str
) -> None:
    zarr_base, home = dirs
    proc = run_script(["--test", "--print-config"], zarr_base, home, extra_env=extra_env)

    assert proc.returncode != 0
    assert needle in proc.stderr
    assert "--test is a safety boundary" in proc.stderr
    # The guard fires before the config dump: a prod value must be stopped,
    # not printed and then stopped.
    assert proc.stdout == ""


@pytest.mark.parametrize(
    "flag",
    ["--dataset", "--limit"],
    ids=["dataset", "limit"],
)
def test_value_flag_refuses_test_as_its_value(dirs: tuple[Path, Path], flag: str) -> None:
    """`--dataset --test` / `--limit --test` (value missing) must not swallow
    the --test token as the flag's value -- that used to leave TEST_MODE
    unset and no guard running, while the pre-pass had already applied test
    defaults on top of an ambient prod S3_BUCKET. Refused outright now, the
    same way --requeue already refuses a `--`-prefixed value.
    """
    zarr_base, home = dirs
    proc = run_script(
        [flag, "--test", "--print-config"],
        zarr_base,
        home,
        extra_env={"S3_BUCKET": "nemar"},
    )

    assert proc.returncode != 0
    assert "requires a value" in proc.stderr
    assert proc.stdout == ""


def test_test_api_url_unset_on_plain_prod_run(dirs: tuple[Path, Path]) -> None:
    """A TEST_API_URL left exported from an earlier --test session must not
    leak into a later plain (prod) run -- the `nemar` CLI would otherwise
    keep pointing at api-test.nemar.org during a supposed prod conversion.
    """
    zarr_base, home = dirs
    proc = run_script(
        ["--print-config"],
        zarr_base,
        home,
        extra_env={"TEST_API_URL": "https://api-test.nemar.org"},
    )

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["TEST_API_URL"] == ""
    assert "unsetting stale TEST_API_URL" in proc.stderr


def test_explicit_zarr_jobs_wins_over_test_default(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(["--test", "--print-config"], zarr_base, home, extra_env={"ZARR_JOBS": "2"})

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["JOBS"] == "2"


def test_explicit_worker_memory_bounds_win(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(
        ["--print-config"],
        zarr_base,
        home,
        extra_env={"ZARR_ASYNC__CONCURRENCY": "8", "MALLOC_ARENA_MAX": "4"},
    )

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["ZARR_ASYNC__CONCURRENCY"] == "8"
    assert cfg["MALLOC_ARENA_MAX"] == "4"


@pytest.mark.parametrize("mode", [[], ["--test"]])
def test_worker_memory_bounds_reach_child_processes(
    dirs: tuple[Path, Path], mode: list[str]
) -> None:
    """The bounds only work if the Python driver and its pool workers SEE them,
    so check the exported environment of a child shell, the same way
    test_test_mode_env_vars_are_exported does, in both prod and --test mode."""
    zarr_base, home = dirs
    env = base_env(zarr_base, home)
    wrapper = (
        f'trap "env" EXIT; source {shlex.quote(str(SCRIPT))} '
        f"{' '.join(mode)} --print-config >/dev/null 2>/dev/null"
    )
    proc = subprocess.run(
        ["bash", "-c", wrapper],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    dumped = dict(line.partition("=")[::2] for line in proc.stdout.splitlines() if "=" in line)
    assert dumped.get("ZARR_ASYNC__CONCURRENCY") == "3"
    assert dumped.get("MALLOC_ARENA_MAX") == "2"


def test_test_mode_env_vars_are_exported(dirs: tuple[Path, Path]) -> None:
    """A regression that drops `export` from one of the pre-pass's defaults
    must fail this test: `source`s the script in a `bash -c` wrapper and
    dumps the CHILD shell's own environment (via a trap on EXIT, fired when
    --print-config's `exit 0` unwinds the sourcing shell) rather than
    hallu-zarr.sh's stdout, so this is checking real export visibility to a
    child process (the `nemar` CLI, in the real run path), not just that the
    variable has a value in the current shell.
    """
    zarr_base, home = dirs
    env = base_env(zarr_base, home)
    wrapper = (
        f'trap "env" EXIT; source {shlex.quote(str(SCRIPT))} --test --print-config '
        ">/dev/null 2>/dev/null"
    )
    proc = subprocess.run(
        ["bash", "-c", wrapper],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    dumped: dict[str, str] = {}
    for line in proc.stdout.splitlines():
        if "=" in line:
            key, _, value = line.partition("=")
            dumped[key] = value

    for name in (
        "TEST_API_URL",
        "API_BASE",
        "S3_BUCKET",
        "ZARR_AWS_PROFILE",
        "ZARR_STATE_DIR",
        "ZARR_WORK_DIR",
        "ZARR_JOBS",
        "ZARR_CONTRACT_BASE",
    ):
        assert name in dumped, f"{name} missing from child env -- not exported?"

    assert dumped["TEST_API_URL"] == "https://api-test.nemar.org"
    assert dumped["API_BASE"] == "https://api-test.nemar.org"
    assert dumped["S3_BUCKET"] == "nemar-dev"
    assert dumped["ZARR_AWS_PROFILE"] == "nemar-zarr-dev"
    assert dumped["ZARR_STATE_DIR"] == f"{zarr_base}/zarr-state-test"
    assert dumped["ZARR_WORK_DIR"] == f"{zarr_base}/zarr-scratch-test"
    # --test no longer defaults a branch to follow (signed deploy-dev/ tags instead).
    assert "ZARR_DRIVER_REF" not in dumped
    assert dumped["ZARR_JOBS"] == "4"


def test_secrets_present_in_test_state_dir_flips_token(
    dirs: tuple[Path, Path],
) -> None:
    zarr_base, home = dirs
    test_state_dir = zarr_base / "zarr-state-test"
    test_state_dir.mkdir(parents=True)
    (test_state_dir / ".zarr-secrets.env").write_text("NEMAR_WEBHOOK_TOKEN=abc123\n")

    proc = run_script(["--test", "--print-config"], zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["NEMAR_WEBHOOK_TOKEN"] == "present"


def test_secrets_at_prod_path_not_used_in_test_mode(
    dirs: tuple[Path, Path],
) -> None:
    """A secrets file sitting at the PROD state dir must not be read by a
    --test run -- each instance reads only its own state dir's secrets file.
    """
    zarr_base, home = dirs
    prod_state_dir = zarr_base / "zarr-state"
    prod_state_dir.mkdir(parents=True)
    (prod_state_dir / ".zarr-secrets.env").write_text("NEMAR_WEBHOOK_TOKEN=prodtoken\n")

    proc = run_script(["--test", "--print-config"], zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["NEMAR_WEBHOOK_TOKEN"] == "absent"


@pytest.mark.parametrize(
    "args",
    [
        ["--print-config", "--test"],
        ["--test", "--dataset", "xx099905", "--print-config"],
        ["--requeue", "all", "--test", "--print-config"],
        ["--backfill-dir-formats", "--test", "--print-config"],
        ["--preview-engine-bump", "--test", "--print-config"],
    ],
    ids=[
        "print-config-before-test",
        "test-dataset-print-config",
        "requeue-all-test-print-config",
        "backfill-dir-formats-test-print-config",
        "preview-engine-bump-test-print-config",
    ],
)
def test_flag_order_and_combinations_resolve_test_defaults(
    dirs: tuple[Path, Path], args: list[str]
) -> None:
    zarr_base, home = dirs
    proc = run_script(args, zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    cfg = parse_config(proc.stdout)
    assert cfg["TEST_MODE"] == "1"
    assert cfg["S3_BUCKET"] == "nemar-dev"
    assert cfg["API_BASE"] == "https://api-test.nemar.org"
    assert cfg["TEST_API_URL"] == "https://api-test.nemar.org"

    if "--dataset" in args:
        assert cfg["ONLY_DATASET"] == "xx099905"
    if "--requeue" in args:
        assert cfg["REQUEUE"] == "all"
    if "--backfill-dir-formats" in args:
        assert cfg["BACKFILL_DIR_FORMATS"] == "1"
    if "--preview-engine-bump" in args:
        assert cfg["PREVIEW_ENGINE_BUMP"] == "1"


@pytest.mark.skipif(
    _bin_bash_major_version() != 3,
    reason="/bin/bash is not bash 3.x on this machine",
)
def test_fails_loud_under_bash_3(dirs: tuple[Path, Path]) -> None:
    """The --test host guards (_is_prod_api_host) use ${var,,} lowercasing,
    a bash 4.0+ expansion. Under bash 3.2 (macOS's stock /bin/bash) that is
    a "bad substitution": the function errors and returns non-zero, so its
    `if _is_prod_api_host ...` caller reads that as "not prod" and every
    host guard would silently PASS -- the failure this whole PR exists to
    close, just moved to a different layer. The version assertion right
    after `set -uo pipefail` has to catch this before anything else runs,
    invoked here via the real /bin/bash rather than whatever `bash` PATH
    resolves to for the other tests in this file.
    """
    zarr_base, home = dirs
    env = base_env(zarr_base, home)
    proc = subprocess.run(
        ["/bin/bash", str(SCRIPT), "--print-config"],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert proc.returncode != 0
    assert "requires bash 4+" in proc.stderr


def test_print_config_creates_no_files_in_test_mode(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(["--test", "--print-config"], zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    assert tree_entries(zarr_base) == []


def test_print_config_creates_no_files_in_prod_mode(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(["--print-config"], zarr_base, home)

    assert proc.returncode == 0, proc.stderr
    assert tree_entries(zarr_base) == []


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-v"]))


# ---------------------------------------------------------------------------
# Engine-bump ack file lifecycle (#1172, ADR 0033)
# ---------------------------------------------------------------------------

FAKE_PY = """#!/usr/bin/env python3
# Stands in for the venv's python. Records the argv of every `qpy` call so a
# test can assert which flags reconcile was given, and hands the `-c` probes
# `setup()` makes to a real interpreter. It stands in for the INTERPRETER, never
# for hallu-zarr.sh's own logic: the ack file is found, consumed and re-armed by
# the real script.
import os
import sys

argv = sys.argv[1:]
if argv[:1] == ["-c"]:
    # setup()'s biosigio probes (import guard, floor check). These run for REAL, in
    # the interpreter that runs the tests, against a `biosigio` package the test
    # wrote whose only content is a `__version__`: the script's own version
    # comparison is what is under test, not biosigIO.
    real = os.environ["FAKE_REAL_PYTHON"]
    os.execv(real, [real, *argv])

if "--check-env" in argv:
    # generate_zarr.py --check-env: the scratch-settings preflight, run once
    # before any dataset is dispatched. Ahead of the conversion branch below
    # because it is the same script, and recorded as its full argv rather than
    # as a DRIVER line, so a test asking whether a conversion ran is not
    # answered by the preflight. A test makes it fail by setting CHECK_ENV_RC
    # (and CHECK_ENV_MSG, printed as the driver does, on stderr when
    # CHECK_ENV_STREAM is "stderr", the way a traceback arrives), or runs the
    # REAL driver's check by pointing CHECK_ENV_REAL_DRIVER at it.
    with open(os.environ["QPY_LOG"], "a") as fh:
        fh.write(" ".join(argv) + chr(10))
    real_driver = os.environ.get("CHECK_ENV_REAL_DRIVER")
    if real_driver:
        real = os.environ["FAKE_REAL_PYTHON"]
        os.execv(real, [real, real_driver, "--check-env"])
    rc = int(os.environ.get("CHECK_ENV_RC", "0"))
    if rc:
        stream = sys.stderr if os.environ.get("CHECK_ENV_STREAM") == "stderr" else sys.stdout
        print(os.environ.get("CHECK_ENV_MSG", "::error::invalid scratch setting"), file=stream)
    sys.exit(rc)

if argv[:1] and argv[0].endswith("generate_zarr.py"):
    # The conversion driver. Its exit code is the one thing the drain loop
    # reads from it when it writes no callback, and that loop is what is under
    # test, so the code comes from the test (FAKE_DRIVER_RC, default 0).
    with open(os.environ["QPY_LOG"], "a") as fh:
        fh.write("DRIVER " + " ".join(argv[1:]) + chr(10))
    with open(os.environ["QPY_LOG"] + ".pids", "a") as fh:
        fh.write(str(os.getpid()) + chr(10))
    with open(os.environ["QPY_LOG"] + ".env", "a") as fh:
        fh.write("ZARR_LEDGER_DIR=" + os.environ.get("ZARR_LEDGER_DIR", "<unset>") + chr(10))
    if os.environ.get("FAKE_DRIVER_CALLBACK") and "--callback-out" in argv:
        # The callback body the driver writes on every outcome, when a test
        # wants to see what the script does with it.
        with open(argv[argv.index("--callback-out") + 1], "w") as fh:
            fh.write(os.environ["FAKE_DRIVER_CALLBACK"])
    import time

    if os.environ.get("FAKE_DRIVER_CHILD"):
        # A worker of the driver's: it must go with the driver when the driver is stopped.
        import subprocess

        child = subprocess.Popen(["sleep", "60"])
        with open(os.environ["QPY_LOG"] + ".childpids", "a") as fh:
            fh.write(str(child.pid) + chr(10))
    delay = os.environ.get("FAKE_DRIVER_TERM_DELAY")
    if delay:
        # A driver that takes its time to stop, and says when it has.
        import signal

        def _stop(signum, frame):
            time.sleep(float(delay))
            with open(os.environ["QPY_LOG"] + ".exited", "w") as fh:
                fh.write("exited")
            sys.exit(143)

        signal.signal(signal.SIGTERM, _stop)
    time.sleep(float(os.environ.get("FAKE_DRIVER_SLEEP", "0")))
    sys.exit(int(os.environ.get("FAKE_DRIVER_RC", "0")))

with open(os.environ["QPY_LOG"], "a") as fh:
    fh.write(" ".join(argv) + chr(10))

if "reconcile" in argv:
    print(os.environ.get("QPY_RECONCILE_OUT", "queued=0 parked=0"))
if "heartbeat" in argv:
    print(os.environ.get("QPY_HEARTBEAT_OUT", "1"))
if "next" in argv:
    # QPY_NEXT is the queue, one `<id>TAB<version>` per `;`, handed out one per
    # `next` call. Unset (the default) prints nothing: an empty line ends the
    # drain immediately.
    # Each row is claimed with an exclusive create, as the real queue claims one
    # inside a transaction, so two slots asking at once can never both be handed it.
    queue = [row for row in os.environ.get("QPY_NEXT", "").split(";") if row]
    claims = os.environ["QPY_LOG"] + ".claims"
    os.makedirs(claims, exist_ok=True)
    for i, row in enumerate(queue):
        try:
            os.close(os.open(os.path.join(claims, str(i)), os.O_CREAT | os.O_EXCL))
        except FileExistsError:
            continue
        print(row)
        break
sys.exit(0)
"""

FAKE_NEMAR = """#!/bin/sh
# `nemar dataset download <id> --no-data -o <dir>`, the metadata clone each
# queued dataset starts with. The drain loop's handling of the driver's exit is
# what is under test, not the clone, and the driver stand-in never reads the
# clone, so an empty directory is the whole job.
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then mkdir -p "$2"; fi
  shift
done
exit 0
"""

FAKE_UV = """#!/bin/sh
# hallu-zarr.sh installs biosigIO with `uv pip install ... || true`. The fake
# python above answers the import guard, so the install has nothing to do --
# and a real uv here would reach the network on every case. It appends the
# contents of the requirements file it was handed (`-r FILE`) to $UV_LOG, so a
# test can see which checkout's pins the install read.
prev=""
for arg in "$@"; do
  if [ "$prev" = "-r" ] && [ -n "$UV_LOG" ]; then cat "$arg" >> "$UV_LOG"; fi
  prev="$arg"
done
exit 0
"""

FLOCK_SHIM = """#!/usr/bin/env python3
# util-linux flock, absent on macOS: `flock [-n] [-u] FD`, the only forms
# hallu-zarr.sh uses. It locks the descriptor bash opened and passed down, so two
# processes contend exactly as they do under the real tool.
import fcntl
import sys
import time

args = sys.argv[1:]
fd = int(args[-1])
try:
    if "-u" in args:
        fcntl.flock(fd, fcntl.LOCK_UN)
    elif "-w" in args:  # wait up to N seconds, then exit 1, as util-linux does
        deadline = time.monotonic() + float(args[args.index("-w") + 1])
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    sys.exit(1)
                time.sleep(0.02)
    else:
        fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if "-n" in args else 0))
except BlockingIOError:
    sys.exit(1)
"""


def _write_exec(path: Path, body: str) -> None:
    path.write_text(body)
    path.chmod(0o755)


# ---------------------------------------------------------------------------
# Signed deploy tags (ADR "The processing host deploys only owner-signed tags",
# #1379). Real `git` and real `ssh-keygen` keys; nothing about the signature check
# is stood in for.
# ---------------------------------------------------------------------------

# The test's own git calls ignore the developer's global and system config: a
# `tag.gpgSign = true` there would sign the tags these tests need unsigned.
GIT_ENV = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
OWNER = ["-c", "user.name=owner", "-c", "user.email=owner@example.org"]
BOT = [
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
]


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
        env=GIT_ENV,
    ).stdout.strip()


@pytest.fixture(scope="session")
def deploy_keys(tmp_path_factory) -> dict[str, Path]:
    """One key the anchor trusts, one it does not, and a second signer (the release
    workflow's key) that a test adds to the anchor itself; made once per session."""
    keys = tmp_path_factory.mktemp("deploy-keys")
    out = {}
    for name in ("trusted", "unknown", "ci"):
        subprocess.run(
            ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", name, "-f", str(keys / name)],
            check=True,
        )
        out[name] = keys / name
    return out


def sign_tag(repo: Path, name: str, rev: str, key: Path) -> None:
    """What the owner runs per release, with this test's key."""
    _git(
        repo,
        *OWNER,
        "-c",
        "gpg.format=ssh",
        "-c",
        f"user.signingkey={key}",
        "tag",
        "-s",
        "-f",
        name,
        rev,
        "-m",
        f"processing host deploy {name}",
    )


def unsigned_tag(repo: Path, name: str, rev: str) -> None:
    """An annotated, unsigned tag shaped like the one auto-tag creates."""
    _git(repo, *BOT, "tag", "-a", "-f", name, rev, "-m", f"Release {name}")


MARKER = "# MARKER-1379: merged without a signed deploy tag"


def commit_marker(upstream: Path, marker: str = MARKER) -> str:
    """A merged commit that touches the driver, this script and the pins."""
    for rel in ("generate_zarr.py", "hallu-zarr.sh", "requirements.txt"):
        f = upstream / "scripts" / "zarr" / rel
        f.write_text(f.read_text() + marker + "\n")
    _git(upstream, "add", "-A")
    _git(upstream, *OWNER, "commit", "-q", "-m", marker)
    return _git(upstream, "rev-parse", "HEAD")


def clone_has(clone: Path, text: str) -> bool:
    return any(text in f.read_text() for f in (clone / "scripts" / "zarr").glob("*") if f.is_file())


@pytest.fixture
def ack_run(tmp_path: Path, deploy_keys):
    """A runnable hallu-zarr.sh whose queue calls are recorded.

    Everything the script itself decides runs for real: setup() resets a REAL
    git clone (of a local path whose URL satisfies the nemarOrg/nemar-cli
    check), the drift guard compares real files, the lock is taken, and the ack
    file is found and consumed by the script. Only the two things this test has
    no business running are stood in for -- the interpreter that would import
    biosigIO and execute zarr_queue.py, and the installer.
    """
    zarr_base = tmp_path / "zarr-base"
    home = tmp_path / "home"
    state = zarr_base / "zarr-state"
    zarr_base.mkdir()
    home.mkdir()

    # A local "remote" whose path contains nemarOrg/nemar-cli, because setup()
    # refuses a clone whose origin URL does not.
    upstream = tmp_path / "nemarOrg" / "nemar-cli"
    (upstream / "scripts" / "zarr").mkdir(parents=True)
    for name in ("generate_zarr.py", "zarr_queue.py"):
        (upstream / "scripts" / "zarr" / name).write_text("# stub\n")
    (upstream / "scripts" / "zarr" / "requirements.txt").write_text("biosigio-stub==1\n")
    # The clone's copy of THIS script, byte-identical, so the drift guard is the
    # no-op it is in the real deployment rather than noise on stderr.
    (upstream / "scripts" / "zarr" / "hallu-zarr.sh").write_text(SCRIPT.read_text())
    git = ["git", "-C", str(upstream)]
    subprocess.run([*git[:1], "init", "-q", "-b", "main", str(upstream)], check=True)
    subprocess.run([*git, "config", "user.email", "t@example.org"], check=True)
    subprocess.run([*git, "config", "user.name", "t"], check=True)
    subprocess.run([*git, "add", "-A"], check=True)
    subprocess.run([*git, "commit", "-q", "-m", "stub driver"], check=True)

    driver_repo = state / "nemar-cli"
    driver_repo.parent.mkdir(parents=True, exist_ok=True)
    # The deployed release: its commit signed by the owner, for production and for
    # --test, and the owner's anchor at the default path, outside the clone.
    first = _git(upstream, "rev-parse", "HEAD")
    sign_tag(upstream, "deploy/v1.0.0", first, deploy_keys["trusted"])
    sign_tag(upstream, "deploy-dev/v1.0.0", first, deploy_keys["trusted"])
    trust_file = home / ".config" / "nemar" / "zarr-deploy-allowed-signers"
    trust_file.parent.mkdir(parents=True)
    pub = deploy_keys["trusted"].with_suffix(".pub").read_text().strip()
    trust_file.write_text(f"# the owner's deploy signing key\nowner@example.org {pub}\n")
    subprocess.run(
        ["git", "clone", "-q", "--branch", "main", str(upstream), str(driver_repo)],
        check=True,
    )

    venv_bin = tmp_path / "venv" / "bin"
    venv_bin.mkdir(parents=True)
    _write_exec(venv_bin / "python", FAKE_PY)

    fake_bin = tmp_path / "fakebin"
    fake_bin.mkdir()
    _write_exec(fake_bin / "uv", FAKE_UV)
    _write_exec(fake_bin / "nemar", FAKE_NEMAR)
    if shutil.which("flock") is None:
        _write_exec(fake_bin / "flock", FLOCK_SHIM)

    qpy_log = tmp_path / "qpy.log"
    ack_file = state / ".zarr-engine-bump-ack"
    stubs = tmp_path / "stubs"

    def run(
        reconcile_out: str = "queued=0 parked=0",
        extra_env: dict[str, str] | None = None,
        args: list[str] | None = None,
        # In range for the two-sided check in setup(): [BIOSIGIO_FLOOR, BIOSIGIO_CAP).
        biosigio_version: str = "1.2.14",
        packaging_importable: bool = True,
        background: bool = False,
        # Appended to the stub `biosigio/__init__.py`, for a case that needs the
        # probe to say more than the version.
        biosigio_init_extra: str = "",
    ) -> subprocess.CompletedProcess[str]:
        # The venv's `biosigio`: a package that is only a version, which is all
        # setup()'s floor check reads. `packaging_importable=False` shadows
        # `packaging` with a module that fails to import, which is what a venv
        # without it looks like to the check's fallback.
        shutil.rmtree(stubs, ignore_errors=True)
        (stubs / "biosigio").mkdir(parents=True)
        (stubs / "biosigio" / "__init__.py").write_text(
            f'__version__ = "{biosigio_version}"\n{biosigio_init_extra}'
        )
        if not packaging_importable:
            (stubs / "packaging").mkdir()
            (stubs / "packaging" / "__init__.py").write_text(
                'raise ImportError("packaging is not installed in this venv")\n'
            )
        env = base_env(zarr_base, home)
        env["PATH"] = f"{fake_bin}{os.pathsep}{env['PATH']}"
        env.update(
            {
                # These cases are about one drain's handling of the queue; the slots
                # have their own cases below.
                "ZARR_SLOTS": "1",
                "ZARR_DRIVER_REPO": str(driver_repo),
                "UV_LOG": str(tmp_path / "uv.log"),
                "ZARR_VENV_DIR": str(venv_bin.parent),
                "QPY_LOG": str(qpy_log),
                "QPY_RECONCILE_OUT": reconcile_out,
                "FAKE_REAL_PYTHON": sys.executable,
                "PYTHONPATH": str(stubs),
            }
        )
        if extra_env:
            env.update(extra_env)
        if background:  # the running process, for a test that signals it
            return subprocess.Popen(  # type: ignore[return-value]
                ["bash", str(SCRIPT), *(args or [])],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                # Run from a shell as a background job, pytest itself starts with SIGINT
                # ignored, and a child inherits that; a slot run directly does not.
                preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL),
            )
        return subprocess.run(
            ["bash", str(SCRIPT), *(args or [])],
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )

    def qpy_calls() -> list[str]:
        return qpy_log.read_text().splitlines() if qpy_log.exists() else []

    return run, qpy_calls, ack_file, qpy_log


def test_ack_file_is_consumed_by_exactly_one_run(ack_run) -> None:
    """The two-step engine bump (ADR 0033): merging a bump deploys
    it, so a bump over the requeue limit re-queues NOTHING until an operator
    touches the ack file -- and that file arms exactly ONE run.

    Untested in bash until now, and the failure modes are both bad and silent:
    an ack that is not consumed re-queues the whole back catalog on every
    hourly tick, and one consumed without being passed on leaves an operator
    who did the two-step procedure with nothing to show for it.
    """
    run, qpy_calls, ack_file, _ = ack_run

    ack_file.parent.mkdir(parents=True, exist_ok=True)
    ack_file.touch()
    first = run()
    assert first.returncode == 0, first.stderr
    reconciles = [c for c in qpy_calls() if "reconcile" in c]
    assert len(reconciles) == 1, qpy_calls()
    assert "--engine-requeue-ack" in reconciles[0]
    # Consumed BEFORE the run, so a crash mid-reconcile cannot leave it armed.
    assert not ack_file.exists()
    assert "consumed" in first.stdout + first.stderr

    second = run()
    assert second.returncode == 0, second.stderr
    reconciles = [c for c in qpy_calls() if "reconcile" in c]
    assert len(reconciles) == 2, qpy_calls()
    assert "--engine-requeue-ack" not in reconciles[1]


# ---------------------------------------------------------------------------
# The scratch-settings preflight runs once, before any dataset is dispatched
# ---------------------------------------------------------------------------

BAD_SETTING = "::error::invalid scratch setting: ZARR_SCRATCH_HEADROOM_BYTES='10G' is not a number"


def test_a_bad_scratch_setting_stops_the_whole_run_before_the_queue_is_touched(ack_run) -> None:
    """Checked per dataset, a typo in the crontab posts `failed` for every dataset
    the drain visits and burns a queue attempt on each. Checked here, once, it stops
    the run with the message and leaves the queue and D1 alone."""
    run, qpy_calls, _, _ = ack_run
    done = run(extra_env={"CHECK_ENV_RC": "1", "CHECK_ENV_MSG": BAD_SETTING})
    assert done.returncode != 0
    assert "ZARR_SCRATCH_HEADROOM_BYTES='10G' is not a number" in done.stderr
    assert "refusing to dispatch any dataset" in done.stderr
    calls = qpy_calls()
    assert any("--check-env" in c for c in calls), calls
    # No reconcile, no `next`, nothing that touches the queue.
    assert [c for c in calls if "--check-env" not in c] == [], calls


def test_a_bad_scratch_setting_also_stops_a_single_dataset_run(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    done = run(
        args=["--dataset", "nm000001"],
        extra_env={"CHECK_ENV_RC": "1", "CHECK_ENV_MSG": BAD_SETTING},
    )
    assert done.returncode != 0
    assert "is not a number" in done.stderr
    assert [c for c in qpy_calls() if "--check-env" not in c] == []


def test_valid_scratch_settings_let_the_run_proceed_to_the_queue(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    done = run()
    assert done.returncode == 0, done.stderr
    calls = qpy_calls()
    check = next(i for i, c in enumerate(calls) if "--check-env" in c)
    reconcile = next(i for i, c in enumerate(calls) if "reconcile" in c)
    assert check < reconcile, calls
    assert sum("--check-env" in c for c in calls) == 1, "checked once per run, not per dataset"


def test_stats_and_requeue_still_work_with_a_bad_scratch_setting(ack_run) -> None:
    """The check sits after every early exit, so an operator can still read the queue
    and revive recordings to find out what a bad setting did."""
    run, qpy_calls, _, _ = ack_run
    bad = {"CHECK_ENV_RC": "1", "CHECK_ENV_MSG": BAD_SETTING}
    stats = run(args=["--stats"], extra_env=bad)
    assert stats.returncode == 0, stats.stderr
    requeue = run(args=["--requeue", "failed"], extra_env=bad)
    assert requeue.returncode == 0, requeue.stderr
    calls = qpy_calls()
    assert any(c.endswith("stats") for c in calls), calls
    assert any("requeue" in c for c in calls), calls
    assert not any("--check-env" in c for c in calls), calls


def test_a_message_the_driver_prints_on_stderr_reaches_the_error_log(ack_run) -> None:
    """The check's stderr is merged into what the script reports, so a traceback is
    logged as an ERROR line (and teed to the log file) instead of vanishing."""
    run, _, _, _ = ack_run
    done = run(
        extra_env={
            "CHECK_ENV_RC": "1",
            "CHECK_ENV_STREAM": "stderr",
            "CHECK_ENV_MSG": "Traceback (most recent call last): ValueError: boom",
        }
    )
    assert done.returncode != 0
    assert "ERROR: Traceback (most recent call last): ValueError: boom" in done.stderr


def test_the_real_driver_refuses_a_bad_setting_through_the_real_wiring(ack_run) -> None:
    """hallu-zarr.sh runs the REAL `generate_zarr.py --check-env`: its message and its
    exit status are what stop the run, with the queue untouched."""
    run, qpy_calls, _, _ = ack_run
    done = run(
        extra_env={
            "CHECK_ENV_REAL_DRIVER": str(SCRIPT.with_name("generate_zarr.py")),
            "ZARR_SCRATCH_HEADROOM_BYTES": "10G",
        }
    )
    assert done.returncode != 0
    assert "ZARR_SCRATCH_HEADROOM_BYTES" in done.stderr
    assert "refusing to dispatch any dataset" in done.stderr
    assert [c for c in qpy_calls() if "--check-env" not in c] == []


def test_the_real_driver_accepts_the_default_settings_through_the_real_wiring(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    done = run(extra_env={"CHECK_ENV_REAL_DRIVER": str(SCRIPT.with_name("generate_zarr.py"))})
    assert done.returncode == 0, done.stderr
    assert any("reconcile" in c for c in qpy_calls()), qpy_calls()


# ---------------------------------------------------------------------------
# The run's ready body is posted as it is, and its counts reach the queue
# ---------------------------------------------------------------------------

STAND_IN_CURL = """#!/bin/sh
# Records each call as one compact JSON line: the full argv and the JSON body the
# call carries. `--data @file` is read, as curl does.
argv_json="$(printf '%s\n' "$@" | jq -R . | jq -cs .)"
payload=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--data" ]; then shift; payload="$1"; fi
  shift
done
case "$payload" in @*) payload="$(cat "${payload#@}")" ;; esac
jq -cn --argjson argv "$argv_json" --argjson payload "$payload" \
  '{argv: $argv, payload: $payload}' >> "$CURL_LOG"
"""

WEBHOOK_URL = "https://hooks.example.test/webhooks/zarr-ready"


@pytest.fixture
def drain_one(ack_run, tmp_path: Path):
    """The queue drain handling one dataset: `next` serves it once, the conversion
    driver writes the body a test chooses, `curl` records every POST, and the
    metadata clone is `ack_run`'s `FAKE_NEMAR`. The script's own handling of that
    body (what it posts, what it hands `qpy done`) is the real code."""
    run, qpy_calls, _, _ = ack_run
    stubs = tmp_path / "stubbin"
    stubs.mkdir()
    _write_exec(stubs / "curl", STAND_IN_CURL)
    curl_log = tmp_path / "curl.log"

    def go(body: dict, rc: int = 0) -> subprocess.CompletedProcess[str]:
        path = os.pathsep.join(
            [str(stubs), str(tmp_path / "fakebin"), os.environ.get("PATH", "/usr/bin:/bin")]
        )
        return run(
            extra_env={
                "PATH": path,
                "NEMAR_WEBHOOK_TOKEN": "test-token",
                "ZARR_CALLBACK_URL": WEBHOOK_URL,
                "CURL_LOG": str(curl_log),
                "QPY_NEXT": "nm000276\tv1",
                "FAKE_DRIVER_CALLBACK": json.dumps(body),
                "FAKE_DRIVER_RC": str(rc),
            }
        )

    def posts() -> list[dict]:
        """Every curl call, in order: ``{"argv": [...], "payload": {...}}``."""
        lines = curl_log.read_text().splitlines() if curl_log.exists() else []
        return [json.loads(line) for line in lines]

    return go, posts, qpy_calls


UNCHANGED_BODY = {
    "dataset_id": "nm000276",
    "status": "ready",
    "store_count": 12,
    "index_etag": "d41d8cd98f00b204e9800998ecf8427e",
    "commit": "a" * 40,
    "converted": [],
    "removed": [],
    "errors": 0,
    "failed": [],
    "failure_count": 0,
    "data_failures": [],
    "deterministic": False,
    "retryable_failures": 0,
    # Distinct, so a crossed read of the body or a crossed `qpy done` flag shows.
    "pending_count": 28,
    "discovered_count": 40,
    "not_attempted_count": 25,
}


def assert_webhook_post(call: dict) -> None:
    """One call is a POST to the configured webhook with the token and JSON headers."""
    argv = call["argv"]
    assert argv[argv.index("-X") + 1 : argv.index("-X") + 3] == ["POST", WEBHOOK_URL], argv
    headers = [argv[i + 1] for i, arg in enumerate(argv) if arg == "-H"]
    assert headers == ["Content-Type: application/json", "X-Webhook-Token: test-token"], argv
    assert "--data" in argv, argv


def test_an_unchanged_run_is_posted_as_ready_and_its_counts_reach_the_queue(drain_one) -> None:
    """A run that deferred everything and wrote nothing still ends with a `ready` body
    that is POSTed as it is (the `converting` signal before it set the dataset
    pending), and its pending and not-attempted counts go to `qpy done` so the queue
    re-queues it at the shortest delay without spending a retry round."""
    go, posts, qpy_calls = drain_one
    done = go(UNCHANGED_BODY)
    assert done.returncode == 0, done.stderr
    calls = posts()
    assert [c["payload"] for c in calls] == [
        {"dataset_id": "nm000276", "status": "converting"},
        UNCHANGED_BODY,
    ]
    for call in calls:
        assert_webhook_post(call)
    done_calls = [c for c in qpy_calls() if " done " in f" {c} "]
    assert len(done_calls) == 1, qpy_calls()
    # Each flag gets its own count: pending 28, of which 25 were never attempted.
    assert done_calls[0].endswith("done nm000276 v1 --pending-count 28 --not-attempted-count 25")
    assert "RETRYABLE reason" not in done.stdout + done.stderr


def test_a_run_with_retryable_failures_says_so_once(drain_one) -> None:
    go, _, _ = drain_one
    done = go({**UNCHANGED_BODY, "retryable_failures": 3})
    assert done.returncode == 0, done.stderr
    assert done.stderr.count("3 recording(s) failed for a RETRYABLE reason") == 1


def test_a_pending_bump_is_re_raised_as_its_own_error_line(ack_run) -> None:
    """reconcile's output is captured by a command substitution, so its
    pending-ack notice would otherwise reach the log only as part of one
    summary line. A bump waiting on a human must not be something you find by
    reading to the end of it."""
    run, qpy_calls, ack_file, _ = ack_run

    result = run(reconcile_out="queued=0 ENGINE BUMP PENDING ACK (312 rows)")
    assert result.returncode == 0, result.stderr
    assert "--engine-requeue-ack" not in " ".join(qpy_calls())
    assert "waiting for acknowledgment" in result.stderr
    # And it names both halves of the procedure.
    assert "--preview-engine-bump" in result.stderr
    assert str(ack_file) in result.stderr


def test_the_env_var_form_arms_a_run_without_touching_the_file(ack_run) -> None:
    """ZARR_ENGINE_BUMP_ACK is the one-off form. It must not create or consume
    the file: an operator using it once should not silently disarm a pending
    file-based ack, or leave one behind that arms the next cron tick."""
    run, qpy_calls, ack_file, _ = ack_run

    result = run(extra_env={"ZARR_ENGINE_BUMP_ACK": "1"})
    assert result.returncode == 0, result.stderr
    reconciles = [c for c in qpy_calls() if "reconcile" in c]
    assert "--engine-requeue-ack" in reconciles[0]
    assert "ZARR_ENGINE_BUMP_ACK" in result.stdout + result.stderr
    # No file was created, and none was needed.
    assert not ack_file.exists()


# -- the drain on the driver's subject-information refusal (#1626) --

TWO_QUEUED = "nm000901\tv1.0.0;nm000902\tv1.0.0"


def test_a_subject_info_refusal_stops_the_drain_and_fails_nothing(ack_run) -> None:
    """generate_zarr.py exits 78 when this node's biosigIO cannot leave subject
    information out of a store. That is the node, not the dataset: handled as
    an ordinary failure it would spend a retry attempt of every queued row in
    turn and leave the whole queue `failed` after a few ticks. The drain stops
    on the first one, non-zero, and claims nothing behind it."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(extra_env={"QPY_NEXT": TWO_QUEUED, "FAKE_DRIVER_RC": "78"})

    assert proc.returncode == 78, proc.stdout + proc.stderr
    assert "FATAL" in proc.stderr
    assert "does not meet the converter's floor" in proc.stderr
    assert len(_calls_for(qpy_calls, "next")) == 1, qpy_calls()
    assert [c for c in qpy_calls() if c.startswith("DRIVER ")] != []
    assert _calls_for(qpy_calls, "fail") == [], "no retry attempt may be spent"
    assert _calls_for(qpy_calls, "done") == []


@pytest.mark.parametrize("terminal_exit", [0, 22], ids=["posted", "undelivered"])
def test_a_refusal_still_posts_the_drivers_callback(
    ack_run, tmp_path: Path, terminal_exit: int
) -> None:
    """Deliberate: the `converting` POST at the start of the attempt already set
    the dataset's zarr_status to pending and cleared its failure detail, so
    skipping the refusal's callback would keep nothing and leave the dashboard
    showing a conversion in progress with nothing running (#774). The callback
    goes out on exit 78 as on any other outcome."""
    run, _qpy_calls, _ack_file, _log = ack_run
    curl_log = tmp_path / "curl.log"
    _write_exec(
        tmp_path / "fakebin" / "curl",
        '#!/bin/sh\necho "$@" >> "$CURL_LOG"\n'
        'case "$*" in *.callback.json) exit "$TERMINAL_POST_EXIT";; esac\nexit 0\n',
    )

    proc = run(
        extra_env={
            "QPY_NEXT": "nm000901\tv1.0.0",
            "FAKE_DRIVER_RC": "78",
            "FAKE_DRIVER_CALLBACK": '{"dataset_id": "nm000901", "status": "failed"}',
            "NEMAR_WEBHOOK_TOKEN": "test-token",
            "CURL_LOG": str(curl_log),
            "TERMINAL_POST_EXIT": str(terminal_exit),
        }
    )

    assert proc.returncode == 78, proc.stdout + proc.stderr
    calls = curl_log.read_text().splitlines()
    (converting,) = [c for c in calls if '"status":"converting"' in c]
    (terminal,) = [c for c in calls if "--data @" in c and c.rstrip().endswith(".callback.json")]
    assert "--fail" not in converting.split()
    assert "--retry" not in converting.split()
    assert "--fail" in terminal.split()
    assert "--retry" in terminal.split()
    undelivered = "terminal callback not delivered after retries (curl exit 22)"
    assert (undelivered in proc.stderr) == (terminal_exit == 22)
    assert "zarr_status in D1 reads failed" in proc.stderr


def test_an_ordinary_driver_failure_still_fails_the_row_and_drains_on(ack_run) -> None:
    """The control: any other non-zero exit is the dataset's, takes the queue's
    bounded backoff (`qpy fail`), and the drain moves on to the next row."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(extra_env={"QPY_NEXT": TWO_QUEUED, "FAKE_DRIVER_RC": "1"})

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "does not meet the converter's floor" not in proc.stderr
    assert len(_calls_for(qpy_calls, "next")) == 3, qpy_calls()  # two rows, then empty
    assert len(_calls_for(qpy_calls, "fail")) == 2, qpy_calls()


def test_a_one_off_run_reports_the_refusal_and_keeps_its_exit(ack_run) -> None:
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(
        args=["--dataset", "nm000901"],
        # A local catalog, never the real API.
        extra_env={"FAKE_DRIVER_RC": "78", "API_BASE": public_api()},
    )

    assert proc.returncode == 78, proc.stdout + proc.stderr
    assert "FATAL" in proc.stderr
    assert "does not meet the converter's floor" in proc.stderr
    assert _calls_for(qpy_calls, "fail") == []


@pytest.mark.parametrize(
    "answer",
    [
        (200, {"dataset": {"dataset_id": "nm000901", "visibility": "private"}}),
        (200, {"dataset": {"dataset_id": "nm000901"}}),
        (404, {"error": "Dataset not found"}),
        (500, {}),
        None,
    ],
    ids=["private", "no-visibility", "not-listed", "server-error", "nothing-listening"],
)
def test_a_one_off_run_refuses_a_dataset_not_known_to_be_public(ack_run, answer) -> None:
    run, qpy_calls, _ack_file, _log = ack_run
    if answer is None:
        api = "http://127.0.0.1:9"
    else:
        server, _ = serve_catalog(lambda _id: answer)
        api = base_url(server)

    proc = run(args=["--dataset", "nm000901"], extra_env={"API_BASE": api})

    if answer is not None:
        server.shutdown()
        server.server_close()
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "does not list it as public" in proc.stderr
    assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []


def test_the_refusal_exit_is_the_drivers() -> None:
    """hallu-zarr.sh and generate_zarr.py spell the refusal's exit code twice;
    a change to one alone would make the drain fail every queued row again."""
    sys.path.insert(0, str(SCRIPT.parent))
    try:
        import generate_zarr  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)
    shell = _script_assignment("DRIVER_EXIT_SUBJECT_INFO_UNAVAILABLE")
    assert int(shell) == generate_zarr.EXIT_SUBJECT_INFO_UNAVAILABLE == 78


# -- setup(): the installed biosigIO must be AT the floor, not merely importable --


@pytest.mark.parametrize("packaging_importable", [True, False], ids=["packaging", "tuple"])
@pytest.mark.parametrize(
    "stale", ["1.2.13", "1.2.12", "1.2.11", "1.2.10", "1.2.9", "1.2.8", "1.2.0", "0.9.9"]
)
def test_setup_refuses_a_biosigio_below_the_floor(
    ack_run, stale: str, packaging_importable: bool
) -> None:
    """The install line ends `| tail -2 || true` and `tail` exits 0 whatever uv
    did, so a failed upgrade leaves the venv on its old wheel, which still
    imports. On 1.2.8 a streaming EDF with repeated labels publishes, and the
    converter's header gate cannot catch it (every channel is present, only the
    names collapse), so setup has to stop the run before it converts anything.
    On 1.2.10 no writer can leave subject information out of a store, and the
    converter refuses every dataset (#1626). On 1.2.11 a streamed EDF/BDF
    refusal is a bare OSError the converter no longer types. On 1.2.12 a
    BrainVision data file cut short reads with its tail dropped. On 1.2.13 an
    EDF+D file with a gap between its records reads with a shifted time axis.
    Both comparison paths are driven: `packaging` when the venv has it, the
    numeric-tuple fallback when it does not. "1.2.9" is the case a string
    comparison gets wrong against the 1.2.14 floor: as strings it sorts above."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(biosigio_version=stale, packaging_importable=packaging_importable)

    assert proc.returncode != 0, proc.stdout
    assert "FATAL" in proc.stderr
    assert stale in proc.stderr
    assert "1.2.14 floor" in proc.stderr
    assert qpy_calls() == [], "setup must stop before the queue is touched"


@pytest.mark.parametrize("packaging_importable", [True, False], ids=["packaging", "tuple"])
@pytest.mark.parametrize("version", ["1.2.14", "1.2.14.post1", "1.2.14+local.1"])
def test_setup_accepts_a_final_biosigio_between_the_floor_and_the_cap(
    ack_run, version: str, packaging_importable: bool
) -> None:
    """Compared AS versions: as strings "1.2.13" sorts below "1.2.9", which
    would refuse a node that is at the floor. A post release and a local label
    satisfy `>=1.2.14,<1.2.15` for the resolver, so they satisfy the check."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(biosigio_version=version, packaging_importable=packaging_importable)

    assert proc.returncode == 0, proc.stderr
    assert f"[setup] biosigio {version}" in proc.stdout
    assert any("reconcile" in c for c in qpy_calls()), qpy_calls()


@pytest.mark.parametrize("packaging_importable", [True, False], ids=["packaging", "tuple"])
@pytest.mark.parametrize("version", ["1.2.15", "1.2.15.post1", "1.10.0", "2.0.0"])
def test_setup_refuses_a_biosigio_at_or_above_the_cap(
    ack_run, version: str, packaging_importable: bool
) -> None:
    """The pin is `<1.2.15` because a biosigIO release is read before the
    converter takes it. An install that went wrong (a resolver conflict, a
    venv someone upgraded by hand) can leave a newer one behind, and the
    install line hides it (`| tail -2 || true`), so setup refuses it. "1.10.0"
    is the case a string comparison gets wrong: as strings it sorts below."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(biosigio_version=version, packaging_importable=packaging_importable)

    assert proc.returncode != 0, proc.stdout
    assert "FATAL" in proc.stderr
    assert version in proc.stderr
    assert "1.2.15 cap" in proc.stderr
    assert qpy_calls() == [], "setup must stop before the queue is touched"


@pytest.mark.parametrize("packaging_importable", [True, False], ids=["packaging", "tuple"])
@pytest.mark.parametrize(
    "version", ["1.2.14rc1", "1.2.14.dev0", "1.2.14a1", "1.2.15.dev0", "1.2.14.post1.dev0"]
)
def test_setup_refuses_a_pre_release_on_both_paths(
    ack_run, version: str, packaging_importable: bool
) -> None:
    """`1.2.14rc1` and `1.2.14.dev0` sort BELOW 1.2.14, and a tuple of leading
    digits reads both as (1, 2, 14) and would accept them: the two paths used to
    disagree. Both now refuse every pre-release and dev build."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(biosigio_version=version, packaging_importable=packaging_importable)

    assert proc.returncode != 0, proc.stdout
    assert "FATAL" in proc.stderr
    assert version in proc.stderr
    assert "pre-release" in proc.stderr
    assert qpy_calls() == []


@pytest.mark.parametrize("packaging_importable", [True, False], ids=["packaging", "tuple"])
def test_setup_fails_closed_on_a_version_it_cannot_read(
    ack_run, packaging_importable: bool
) -> None:
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(biosigio_version="not-a-version", packaging_importable=packaging_importable)

    assert proc.returncode != 0, proc.stdout
    assert "FATAL" in proc.stderr
    assert qpy_calls() == []


def test_the_floor_variable_is_the_floor_of_the_spec() -> None:
    """`BIOSIGIO_FLOOR` (what setup() checks) and the `>=` half of
    `BIOSIGIO_SPEC` (what setup() installs) are two spellings of one number, and
    a bump that changes only one leaves a check that either refuses a good node
    or waves a stale one through."""
    text = SCRIPT.read_text()
    floor = next(
        line.split("=", 1)[1].strip('"')
        for line in text.splitlines()
        if line.startswith("BIOSIGIO_FLOOR=")
    )
    spec = next(
        line.split(":-", 1)[1].rstrip('}"')
        for line in text.splitlines()
        if line.startswith("BIOSIGIO_SPEC=")
    )
    assert f">={floor}," in spec + ",", f"floor {floor!r} is not the >= bound of {spec!r}"


def _script_assignment(name: str) -> str:
    text = SCRIPT.read_text()
    return next(
        line.split("=", 1)[1].strip('"')
        for line in text.splitlines()
        if line.startswith(f"{name}=")
    )


def test_the_cap_variable_is_the_cap_of_the_spec() -> None:
    """`BIOSIGIO_CAP` (what setup() refuses at or above) and the `<` half of
    `BIOSIGIO_SPEC` are one number: a bump that raised only the spec would
    install the new release and then refuse to run on it."""
    cap = _script_assignment("BIOSIGIO_CAP")
    spec = _script_assignment("BIOSIGIO_SPEC").split(":-", 1)[1].rstrip('}"')
    assert spec.endswith(f",<{cap}"), f"cap {cap!r} is not the < bound of {spec!r}"


def _floor_probe() -> str:
    """The probe exactly as setup() runs it: the body of the single-quoted
    `BIOSIGIO_FLOOR_PROBE='...'` assignment, which bash passes through as is."""
    text = SCRIPT.read_text()
    start = text.index("BIOSIGIO_FLOOR_PROBE='") + len("BIOSIGIO_FLOOR_PROBE='")
    return text[start : text.index("\n'\n", start)]


def _run_probe(tmp_path: Path, version: str, packaging_importable: bool) -> int:
    """The probe under THIS interpreter (no bash involved, so it runs on any
    host), with a `biosigio` that is only a version and, for the fallback,
    a `packaging` that fails to import."""
    stubs = tmp_path / f"stubs-{packaging_importable}"
    shutil.rmtree(stubs, ignore_errors=True)
    (stubs / "biosigio").mkdir(parents=True)
    (stubs / "biosigio" / "__init__.py").write_text(f'__version__ = "{version}"\n')
    if not packaging_importable:
        (stubs / "packaging").mkdir()
        (stubs / "packaging" / "__init__.py").write_text('raise ImportError("absent")\n')
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            _floor_probe(),
            _script_assignment("BIOSIGIO_FLOOR"),
            _script_assignment("BIOSIGIO_CAP"),
        ],
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONPATH": str(stubs)},
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.stdout.strip() == version, proc.stderr
    return proc.returncode


# The probe's verdict per version, which BOTH comparison paths must reach:
# 0 in range, 3 below the floor or unreadable, 4 at or above the cap, 5 a
# pre-release or dev build.
PROBE_VERDICTS = {
    "1.2.14": 0,
    "1.2.14.0": 0,
    "1.2.14.post1": 0,
    "1.2.14+local.1": 0,
    "1.2.13": 3,
    "1.2.13.post1": 3,
    "1.2.12": 3,
    "1.2.12.post1": 3,
    "1.2.11": 3,
    "1.2.11.post1": 3,
    "1.2.10": 3,
    "1.2.10.post1": 3,
    "1.2.9": 3,
    "1.2.8": 3,
    "0.9.9": 3,
    "not-a-version": 3,
    "1.2.15": 4,
    "1.2.15.0": 4,
    "1.2.15.post1": 4,
    "1.10.0": 4,
    "2.0.0": 4,
    "1.2.14rc1": 5,
    "1.2.14.dev0": 5,
    "1.2.14a1": 5,
    "1.2.14b2": 5,
    "1.2.15.dev0": 5,
    "1.2.15rc1": 5,
    "1.2.14.post1.dev0": 5,
    "1.2.13rc1": 5,
    "1.2.12rc1": 5,
    "1.2.11rc1": 5,
    "1.2.10rc1": 5,
}


@pytest.mark.parametrize("packaging_importable", [True, False], ids=["packaging", "tuple"])
@pytest.mark.parametrize("version", sorted(PROBE_VERDICTS))
def test_both_probe_paths_reach_the_same_verdict(
    tmp_path: Path, version: str, packaging_importable: bool
) -> None:
    if packaging_importable:
        pytest.importorskip("packaging")
    assert _run_probe(tmp_path, version, packaging_importable) == PROBE_VERDICTS[version]


@pytest.mark.parametrize("version", sorted(PROBE_VERDICTS))
def test_the_driver_floor_agrees_with_the_setup_probe(version: str) -> None:
    """setup()'s probe in hallu-zarr.sh (which enforces [1.2.13, 1.2.14)) and
    generate_zarr.py's `final_release` read a version twice, in two languages'
    worth of code. Wherever the probe lets a version through the floor (in
    range, or above the cap), the driver must accept it too, and wherever the
    probe refuses it as below the floor, unreadable or a pre-release, the driver
    must refuse it as well."""
    sys.path.insert(0, str(SCRIPT.parent))
    try:
        import generate_zarr  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)
    release = generate_zarr.final_release(version)
    floor = generate_zarr.final_release(generate_zarr.SUBJECT_INFO_FLOOR)
    driver_accepts = release is not None and floor is not None and release >= floor
    assert driver_accepts == (PROBE_VERDICTS[version] in (0, 4)), version
    # And the node's floor never admits a biosigIO the driver then refuses.
    node_floor = generate_zarr.final_release(_script_assignment("BIOSIGIO_FLOOR"))
    assert node_floor is not None and floor is not None and node_floor >= floor


def _calls_for(qpy_calls, subcommand: str) -> list[str]:
    # A recorded call is `<zarr_queue.py> --db <path> <subcommand> ...`.
    return [c for c in qpy_calls() if subcommand in c.split()]


def test_test_mode_passes_accept_exemplars_to_reconcile(ack_run) -> None:
    """The staging catalog is the xx0999NN exemplar fleet, which reconcile's
    production id filter rejects. `--test` has to hand reconcile
    `--accept-exemplars` or the nightly run reports `rejected=7` and converts
    nothing -- which is what it did for a day (2026-09-03). Asserted on the
    argv the real script builds, not on --print-config, so a later edit that
    drops the flag from `reconcile_args` fails here."""
    run, qpy_calls, _ack_file, _log = ack_run
    proc = run(args=["--test"])
    assert proc.returncode == 0, proc.stderr
    calls = _calls_for(qpy_calls, "reconcile")
    assert len(calls) == 1, qpy_calls()
    assert "--accept-exemplars" in calls[0].split()
    assert "--api-base https://api-test.nemar.org" in calls[0]


def test_plain_run_never_passes_accept_exemplars(ack_run) -> None:
    """Production reconcile must not admit the xx band: no flag without --test."""
    run, qpy_calls, _ack_file, _log = ack_run
    proc = run()
    assert proc.returncode == 0, proc.stderr
    calls = _calls_for(qpy_calls, "reconcile")
    assert len(calls) == 1, qpy_calls()
    assert "--accept-exemplars" not in calls[0].split()


def test_backfill_sweep_gets_accept_exemplars_only_under_test(ack_run) -> None:
    """`--backfill-dir-formats` walks the catalog with the same id filter as
    reconcile, so the staging profile has to opt it in the same way. This is
    the exact class of gap the review of #1211 found (the flag reaching one
    catalog walk and not the other), asserted on the recorded argv for both
    the --test and the plain invocation."""
    run, qpy_calls, _ack_file, _log = ack_run
    proc = run(args=["--test", "--backfill-dir-formats"])
    assert proc.returncode == 0, proc.stderr
    calls = _calls_for(qpy_calls, "backfill-dir-formats")
    assert len(calls) == 1, qpy_calls()
    assert "--accept-exemplars" in calls[0].split()
    assert "--api-base https://api-test.nemar.org" in calls[0]

    proc = run(args=["--backfill-dir-formats"])
    assert proc.returncode == 0, proc.stderr
    calls = _calls_for(qpy_calls, "backfill-dir-formats")
    assert len(calls) == 2, qpy_calls()
    assert "--accept-exemplars" not in calls[1].split()
    assert "--api-base https://api.nemar.org" in calls[1]


# -- convert_dataset: which runs ask the driver for a pending-only retry (#1483) --


def _function_source(name: str) -> str:
    """The text of one shell function in hallu-zarr.sh, from `name() {` to the
    `}` that closes it at column 0."""
    lines = SCRIPT.read_text().splitlines()
    start = lines.index(f"{name}() {{")
    end = next(i for i in range(start + 1, len(lines)) if lines[i] == "}")
    return "\n".join(lines[start : end + 1])


@pytest.mark.parametrize(
    ("statuses", "exit_code"), [([500, 500, 200], 0), ([404], 22)], ids=["retry-500", "fail-404"]
)
def test_terminal_callback_delivery(tmp_path: Path, statuses: list[int], exit_code: int) -> None:
    callback = tmp_path / "dataset.callback.json"
    payload = b'{"dataset_id":"nm000901", "status":"failed","error":"would_remove_every_store"}'
    callback.write_bytes(payload)
    log = tmp_path / "curl.log"
    received: list[bytes] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            assert self.path == "/zarr-ready"
            assert self.headers["X-Webhook-Token"] == "test-token"
            received.append(self.rfile.read(int(self.headers["Content-Length"])))
            index = len(received) - 1
            self.send_response(statuses[min(index, len(statuses) - 1)])
            self.end_headers()

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            proc = subprocess.run(
                [
                    "bash",
                    "-c",
                    f"set -uo pipefail\n{_function_source('post_terminal_callback')}\n"
                    'post_terminal_callback "$1"',
                    "bash",
                    str(callback),
                ],
                env={
                    **base_env(tmp_path, tmp_path),
                    "CALLBACK_URL": f"http://127.0.0.1:{server.server_port}/zarr-ready",
                    "NEMAR_WEBHOOK_TOKEN": "test-token",
                    "LOG_FILE": str(log),
                },
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
        finally:
            server.shutdown()
            thread.join()

    assert proc.returncode == exit_code, proc.stderr + log.read_text()
    assert received == [payload] * len(statuses)


def _driver_argv(tmp_path: Path, *call_args: str) -> list[str]:
    """Run the REAL `convert_dataset` under the script's own `set -uo pipefail`
    and return the argv it gave the driver.

    Everything around it is a stand-in: the driver is a real executable that
    records its arguments and writes the callback the function then reads, and
    `nemar`/`log`/`err`/`safe_rm` are shell functions. The function body itself,
    including the empty-array expansion that has to survive `set -u`, is the
    script's, extracted verbatim.
    """
    record = tmp_path / "argv.txt"
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    python = venv / "bin" / "python"
    python.write_text(
        "#!/bin/sh\n"
        f'printf "%s\\n" "$@" > {shlex.quote(str(record))}\n'
        'while [ "$#" -gt 0 ]; do\n'
        '  if [ "$1" = "--callback-out" ]; then echo "{}" > "$2"; fi\n'
        "  shift\n"
        "done\n"
    )
    python.chmod(0o755)
    work = tmp_path / "work"
    work.mkdir()
    harness = "\n".join(
        [
            "set -uo pipefail",
            f"WORK_DIR={shlex.quote(str(work))}",
            f"LOG_FILE={shlex.quote(str(tmp_path / 'log.txt'))}",
            f"VENV_DIR={shlex.quote(str(venv))}",
            "DRIVER=generate_zarr.py S3_BUCKET=nemar AWS_REGION=us-east-2",
            "CONTRACT_BASE=https://data.example CALLBACK_URL= NEMAR_WEBHOOK_TOKEN=",
            "API_BASE=https://api.example JOBS=2",
            "log() { :; }; err() { :; }",
            'safe_rm() { rm -rf "$1"; }',
            'nemar() { mkdir -p "${@: -1}"; }',
            'DRIVER_PID=""; STOP_REQUESTED=""; heartbeat_start() { :; }; heartbeat_stop() { :; }',
            _function_source("convert_dataset"),
            "convert_dataset " + " ".join(shlex.quote(a) for a in call_args),
        ]
    )
    proc = subprocess.run(
        ["bash", "-c", harness], capture_output=True, text=True, timeout=30, check=False
    )
    assert proc.returncode == 0, proc.stderr
    return record.read_text().splitlines()


def test_the_queue_drain_asks_for_a_pending_only_retry(tmp_path):
    argv = _driver_argv(tmp_path, "on008083", "v1.0.0", "retry-pending")
    assert "--retry-pending" in argv
    # Still a --clean run: the driver decides, and falls back to the full
    # rebuild whenever the published index is not current.
    assert "--clean" in argv


def test_a_one_off_run_is_always_a_full_rebuild(tmp_path):
    # No third argument, under `set -u`: the empty array must expand to nothing
    # rather than abort the function.
    argv = _driver_argv(tmp_path, "on008083", "v1.0.0")
    assert "--retry-pending" not in argv
    assert "--clean" in argv


def test_only_the_drain_loop_passes_the_retry_scope():
    calls = [
        line.strip()
        for line in SCRIPT.read_text().splitlines()
        if "convert_dataset_exclusive " in line and not line.lstrip().startswith("#")
    ]
    assert 'convert_dataset_exclusive "$id" "$version" retry-pending || driver_rc=$?' in calls
    assert 'convert_dataset_exclusive "$ONLY_DATASET" "$v" || only_rc=$?' in calls
    # ...and the lock wrapper is the only thing that calls convert_dataset itself.
    inner = [
        line.strip()
        for line in SCRIPT.read_text().splitlines()
        if line.strip().startswith('convert_dataset "') and not line.lstrip().startswith("#")
    ]
    assert inner == ['convert_dataset "$@"'], inner
    assert len(calls) == 2, calls


# -- the queue verdict for a failed conversion (annex_object_missing, PR #1563) --


def _failure_verdict(
    tmp_path: Path, callback: dict, rc: int = 1, probe_output: str | None = None
) -> list[str]:
    """Run the REAL `convert_dataset` and `record_conversion_failure`, in that
    order, over a driver that writes `callback` and exits `rc`, and return the
    argv each `qpy` call received (one line per call, arguments tab-joined).
    `probe_output`, when given, is handed to the real `record_biosigio_version`
    first, as setup() hands it the biosigIO probe's output.

    The driver, `qpy`, `nemar` and the logging helpers are stand-ins; the two
    functions, the jq reads of the callback, and the choice of queue call are the
    script's own, extracted verbatim.
    """
    record = tmp_path / "qpy.txt"
    cb_src = tmp_path / "callback.json"
    cb_src.write_text(json.dumps(callback))
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    python = venv / "bin" / "python"
    python.write_text(
        "#!/bin/sh\n"
        'while [ "$#" -gt 0 ]; do\n'
        f'  if [ "$1" = "--callback-out" ]; then cp {shlex.quote(str(cb_src))} "$2"; fi\n'
        "  shift\n"
        "done\n"
        f"exit {rc}\n"
    )
    python.chmod(0o755)
    work = tmp_path / "work"
    work.mkdir()
    harness = "\n".join(
        [
            "set -uo pipefail",
            f"WORK_DIR={shlex.quote(str(work))}",
            f"LOG_FILE={shlex.quote(str(tmp_path / 'log.txt'))}",
            f"VENV_DIR={shlex.quote(str(venv))}",
            "DRIVER=generate_zarr.py S3_BUCKET=nemar AWS_REGION=us-east-2",
            "CONTRACT_BASE=https://data.example CALLBACK_URL= NEMAR_WEBHOOK_TOKEN=",
            "API_BASE=https://api.example JOBS=2",
            "log() { :; }; err() { :; }",
            'safe_rm() { rm -rf "$1"; }',
            'nemar() { mkdir -p "${@: -1}"; }',
            f'qpy() {{ local IFS=$\'\\t\'; printf "%s\\n" "$*" >> {shlex.quote(str(record))}; }}',
            'DRIVER_PID=""; STOP_REQUESTED=""; heartbeat_start() { :; }; heartbeat_stop() { :; }',
            "warn() { :; }",
            _function_source("record_biosigio_version"),
            *(
                [f"record_biosigio_version {shlex.quote(probe_output)}"]
                if probe_output is not None
                else []
            ),
            _function_source("convert_dataset"),
            _function_source("record_conversion_failure"),
            "convert_dataset nm000276 v1.0.0 retry-pending || record_conversion_failure nm000276",
        ]
    )
    proc = subprocess.run(
        ["bash", "-c", harness], capture_output=True, text=True, timeout=30, check=False
    )
    assert proc.returncode == 0, proc.stderr
    return record.read_text().splitlines() if record.exists() else []


_KEY = "SHA256E-s982--" + "ab" * 32 + ".vhdr"


def _missing(n: int, *, errors: int | None = None, deterministic: bool = False, **extra) -> dict:
    return {
        "dataset_id": "nm000276",
        "status": "failed",
        "errors": n if errors is None else errors,
        "deterministic": deterministic,
        "annex_missing_count": n,
        "annex_missing_first_path": "sub-01/eeg/sub-01_task-rest_eeg.vhdr",
        "annex_missing_first_key": _KEY,
        **extra,
    }


def test_every_recording_missing_its_object_is_a_retryable_fail(tmp_path):
    (call,) = _failure_verdict(tmp_path, _missing(3))
    argv = call.split("\t")
    assert argv[:2] == ["fail", "nm000276"]
    assert "--deterministic" not in argv, "must take the bounded backoff, not data_failed"
    message = argv[2]
    assert "storage lacks the annex object(s) of all 3 failed recording(s)" in message
    assert f"s3://nemar/nm000276/objects/{_KEY}" in message
    assert "--dataset nm000276 --requeue failed --execute" in message
    assert "fix the upload" in message


def test_a_deterministic_verdict_is_still_terminal(tmp_path):
    # A genuine data failure alongside missing objects: the driver says
    # deterministic, and that wins over the storage message.
    (call,) = _failure_verdict(tmp_path, _missing(1, errors=2, deterministic=True))
    argv = call.split("\t")
    assert argv[-1] == "--deterministic"
    assert "typed data failures" in argv[2]


def test_missing_objects_alongside_infra_failures_get_the_generic_message(tmp_path):
    (call,) = _failure_verdict(tmp_path, _missing(1, errors=2))
    argv = call.split("\t")
    assert "--deterministic" not in argv
    assert argv[2].startswith("conversion failed (see ")


def test_a_producer_error_is_not_blamed_on_storage(tmp_path):
    (call,) = _failure_verdict(tmp_path, _missing(2, error="index failed schema validation"))
    assert call.split("\t")[2].startswith("conversion failed (see ")


def test_a_run_without_a_callback_gets_the_generic_retryable_fail(tmp_path):
    # A crashed driver writes nothing; the verdict must not inherit anything.
    (call,) = _failure_verdict(tmp_path, {"dataset_id": "nm000276", "status": "failed"})
    argv = call.split("\t")
    assert "--deterministic" not in argv
    assert argv[2].startswith("conversion failed (see ")


def test_the_drain_loop_routes_every_failure_through_the_verdict():
    text = SCRIPT.read_text()
    drain = text[
        text.index('convert_dataset_exclusive "$id" "$version" retry-pending || driver_rc=$?') :
    ]
    drain = drain[: drain.index("n=$((n + 1))")]
    assert 'record_conversion_failure "$id"' in drain
    assert "qpy fail" not in drain


# ---------------------------------------------------------------------------
# Slots (ADR 0101): several drains side by side, each with its own lock
# ---------------------------------------------------------------------------


def _config(
    dirs: tuple[Path, Path], *args: str, env: dict[str, str] | None = None
) -> dict[str, str]:
    zarr_base, home = dirs
    proc = run_script([*args, "--print-config"], zarr_base, home, env)
    assert proc.returncode == 0, proc.stderr
    return parse_config(proc.stdout)


def test_four_slots_of_four_workers_are_the_default(dirs: tuple[Path, Path]) -> None:
    cfg = _config(dirs)
    assert cfg["SLOTS"] == "4"
    assert cfg["JOBS"] == "4"
    assert cfg["SLOT"] == ""


def test_zarr_jobs_lowers_the_per_slot_workers_but_never_raises_them(
    dirs: tuple[Path, Path],
) -> None:
    # The crontab of the single-drain days says ZARR_JOBS=24; four slots of 24 is not
    # what anyone meant by it.
    assert _config(dirs, env={"ZARR_JOBS": "24"})["JOBS"] == "4"
    assert _config(dirs, env={"ZARR_JOBS": "2"})["JOBS"] == "2"
    assert _config(dirs, env={"ZARR_JOBS_PER_SLOT": "3", "ZARR_JOBS": "24"})["JOBS"] == "3"
    assert _config(dirs, env={"ZARR_JOBS_PER_SLOT": "6", "ZARR_JOBS": "24"})["JOBS"] == "6"
    assert _config(dirs, env={"ZARR_JOBS_PER_SLOT": "6", "ZARR_JOBS": "2"})["JOBS"] == "2"


def test_one_slot_keeps_zarr_jobs_as_the_worker_count(dirs: tuple[Path, Path]) -> None:
    cfg = _config(dirs, env={"ZARR_SLOTS": "1", "ZARR_JOBS": "24"})
    assert cfg["SLOTS"] == "1"
    assert cfg["JOBS"] == "24"


@pytest.mark.parametrize("value", ["0", "17", "two", "-1", "2.5"])
def test_a_bad_slot_count_stops_the_script(dirs: tuple[Path, Path], value: str) -> None:
    zarr_base, home = dirs
    proc = run_script(["--print-config"], zarr_base, home, {"ZARR_SLOTS": value})
    assert proc.returncode == 1
    assert "ZARR_SLOTS must be an integer from 1 to 16" in proc.stderr
    assert proc.stdout == ""


@pytest.mark.parametrize("value", ["4", "x", "-1"])
def test_a_slot_outside_the_slot_count_stops_the_script(
    dirs: tuple[Path, Path], value: str
) -> None:
    zarr_base, home = dirs
    proc = run_script(["--print-config"], zarr_base, home, {"ZARR_SLOT": value})
    assert proc.returncode == 1
    assert "ZARR_SLOT must be an integer from 0 to 3" in proc.stderr


def test_slot_zero_keeps_the_names_the_single_drain_always_had(
    dirs: tuple[Path, Path],
) -> None:
    zarr_base, _ = dirs
    plain = _config(dirs)
    zero = _config(dirs, env={"ZARR_SLOT": "0"})
    for key in ("WORK_DIR", "LOCK_FILE", "LOG_FILE"):
        assert zero[key] == plain[key]
    assert plain["WORK_DIR"] == f"{zarr_base}/zarr-scratch"
    assert plain["LOCK_FILE"] == f"{zarr_base}/zarr-state/.nm-zarr.lock"
    assert plain["LOG_FILE"] == f"{zarr_base}/zarr-state/.nm-zarr.log"


def test_a_later_slot_has_a_lock_scratch_directory_and_log_of_its_own(
    dirs: tuple[Path, Path],
) -> None:
    zarr_base, _ = dirs
    cfg = _config(dirs, env={"ZARR_SLOT": "2"})
    assert cfg["SLOT"] == "2"
    assert cfg["WORK_DIR"] == f"{zarr_base}/zarr-scratch-slot2"
    assert cfg["LOCK_FILE"] == f"{zarr_base}/zarr-state/.nm-zarr.slot2.lock"
    assert cfg["LOG_FILE"] == f"{zarr_base}/zarr-state/.nm-zarr.slot2.log"
    # The queue, the clone and the venv are what the slots share.
    assert cfg["QUEUE_DB"] == f"{zarr_base}/zarr-state/zarr-queue.db"
    assert cfg["DRIVER_REPO"] == f"{zarr_base}/zarr-state/nemar-cli"


def test_the_staging_run_is_one_slot_that_shares_the_nodes_ledger(
    dirs: tuple[Path, Path],
) -> None:
    zarr_base, _ = dirs
    staging = _config(dirs, "--test")
    production = _config(dirs)
    assert staging["SLOTS"] == "1"
    assert staging["LEDGER_DIR"] == production["LEDGER_DIR"] == f"{zarr_base}/zarr-admission-ledger"
    assert _config(dirs, env={"ZARR_LEDGER_DIR": "/x/ledger"})["LEDGER_DIR"] == "/x/ledger"


def test_print_config_for_a_slot_creates_no_files(dirs: tuple[Path, Path]) -> None:
    zarr_base, home = dirs
    proc = run_script(["--print-config"], zarr_base, home, {"ZARR_SLOT": "3"})
    assert proc.returncode == 0, proc.stderr
    assert tree_entries(zarr_base) == []


def _hold(lock: Path) -> subprocess.Popen[str]:
    """A process that holds ``lock`` the way a running drain does."""
    code = (
        "import fcntl, sys, time\n"
        "fh = open(sys.argv[1], 'w')\n"
        "fcntl.flock(fh, fcntl.LOCK_EX)\n"
        "print('held', flush=True)\n"
        "time.sleep(120)\n"
    )
    lock.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [sys.executable, "-c", code, str(lock)], stdout=subprocess.PIPE, text=True
    )
    assert proc.stdout is not None and proc.stdout.readline().strip() == "held"
    return proc


@pytest.fixture
def holders():
    held: list[subprocess.Popen[str]] = []
    yield held
    for proc in held:
        proc.kill()
        proc.wait()


def _reconciles(qpy_calls) -> int:
    return sum(1 for c in qpy_calls() if "reconcile" in c.split())


def _heartbeats(qpy_calls) -> list[str]:
    # By word: the temporary directory of a test is part of every call's path.
    return [c for c in qpy_calls() if "heartbeat" in c.split()]


def test_a_tick_starts_one_drain_in_every_free_slot(ack_run) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    proc = run(extra_env={"ZARR_SLOTS": "3"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _reconciles(qpy_calls) == 3
    for k in range(3):
        assert f"starting slot {k} (of 3)" in proc.stdout
    assert (state.parent / "zarr-scratch").is_dir()
    assert (state.parent / "zarr-scratch-slot1").is_dir()
    assert (state.parent / "zarr-scratch-slot2").is_dir()
    for k in (1, 2):
        text = (state / f".nm-zarr.slot{k}.log").read_text()
        assert f"[slot {k}]" in text and "run complete" in text


def test_a_slot_that_is_already_draining_is_left_alone(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    holders.append(_hold(state / ".nm-zarr.slot1.lock"))
    proc = run(extra_env={"ZARR_SLOTS": "3"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _reconciles(qpy_calls) == 2
    assert "starting slot 1" not in proc.stdout
    assert not (state.parent / "zarr-scratch-slot1").exists()


def test_slot_zero_holds_the_lock_a_single_drain_always_took(ack_run, holders) -> None:
    # A drain started before this change holds .nm-zarr.lock; the new tick must treat
    # that as slot 0 being busy rather than start a second drain on it.
    run, qpy_calls, ack_file, _ = ack_run
    holders.append(_hold(ack_file.parent / ".nm-zarr.lock"))
    proc = run(extra_env={"ZARR_SLOTS": "2"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _reconciles(qpy_calls) == 1
    assert "starting slot 0" not in proc.stdout
    assert "starting slot 1 (of 2)" in proc.stdout


def test_a_tick_with_every_slot_busy_exits_3_and_touches_nothing(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    holders.append(_hold(state / ".nm-zarr.lock"))
    holders.append(_hold(state / ".nm-zarr.slot1.lock"))
    proc = run(extra_env={"ZARR_SLOTS": "2"})
    assert proc.returncode == 3
    assert "all 2 slot(s) are busy" in proc.stdout
    assert qpy_calls() == []


def test_a_named_slot_that_is_busy_exits_3(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    holders.append(_hold(ack_file.parent / ".nm-zarr.slot2.lock"))
    proc = run(extra_env={"ZARR_SLOTS": "3", "ZARR_SLOT": "2"})
    assert proc.returncode == 3
    assert "this slot is already running" in proc.stdout
    assert qpy_calls() == []


def test_a_one_off_dataset_takes_the_first_free_slot(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    holders.append(_hold(state / ".nm-zarr.lock"))
    proc = run(
        args=["--dataset", "nm000276"],
        extra_env={"ZARR_SLOTS": "3", "API_BASE": public_api()},
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    driver = [c for c in qpy_calls() if c.startswith("DRIVER")]
    assert len(driver) == 1
    assert f"{state.parent}/zarr-scratch-slot1/nm000276" in driver[0]
    assert "[slot 1]" in proc.stdout


def test_a_one_off_dataset_with_every_slot_busy_says_so_and_runs_nothing(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    holders.append(_hold(state / ".nm-zarr.lock"))
    holders.append(_hold(state / ".nm-zarr.slot1.lock"))
    proc = run(
        args=["--dataset", "nm000276"],
        extra_env={"ZARR_SLOTS": "2", "API_BASE": public_api()},
    )
    assert proc.returncode == 3
    assert "all 2 slot(s) are busy; not starting nm000276" in proc.stderr
    assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []


def test_arguments_reach_the_drains_a_tick_starts(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    rows = "nm000001\tv1;nm000002\tv1;nm000003\tv1"
    proc = run(args=["--limit", "1"], extra_env={"ZARR_SLOTS": "2", "QPY_NEXT": rows})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    # Each slot is told --limit 1 and stops after one dataset: two drivers, not three.
    assert len([c for c in qpy_calls() if c.startswith("DRIVER")]) == 2


def test_without_a_limit_the_slots_between_them_take_the_whole_queue(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    rows = "nm000001\tv1;nm000002\tv1;nm000003\tv1"
    proc = run(extra_env={"ZARR_SLOTS": "2", "QPY_NEXT": rows})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    drivers = [c for c in qpy_calls() if c.startswith("DRIVER")]
    assert len(drivers) == 3
    # Each dataset was handed to exactly one slot.
    assert sorted(re.search(r"--dataset-id (\S+)", c).group(1) for c in drivers) == [
        "nm000001",
        "nm000002",
        "nm000003",
    ]


def test_the_driver_gets_the_per_slot_worker_count(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    proc = run(extra_env={"ZARR_SLOTS": "2", "ZARR_JOBS": "24", "QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    driver = [c for c in qpy_calls() if c.startswith("DRIVER")]
    assert len(driver) == 1
    assert "--jobs 4" in driver[0]


def test_the_driver_inherits_the_node_ledger_directory(ack_run) -> None:
    """Exported, not merely set: --print-config prints a shell variable and cannot
    tell the difference, and without the export the ledger is silently off."""
    run, _, ack_file, qpy_log = ack_run
    zarr_base = ack_file.parent.parent
    proc = run(extra_env={"ZARR_SLOTS": "2", "QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    recorded = Path(str(qpy_log) + ".env").read_text().splitlines()
    assert recorded == [f"ZARR_LEDGER_DIR={zarr_base}/zarr-admission-ledger"]
    other = run(
        # The first row is already claimed by the run above, so this one gets the second.
        extra_env={
            "ZARR_SLOTS": "1",
            "QPY_NEXT": "nm000001\tv1;nm000002\tv1",
            "ZARR_LEDGER_DIR": "/x/ledger",
        }
    )
    assert other.returncode == 0, other.stdout + other.stderr
    assert Path(str(qpy_log) + ".env").read_text().splitlines()[-1] == "ZARR_LEDGER_DIR=/x/ledger"


def test_only_one_slot_updates_the_clone_at_a_time(ack_run, holders) -> None:
    """setup() rewrites the shared clone and venv; a second slot must wait for the
    first rather than run git and the installer over it."""
    import time

    run, qpy_calls, ack_file, _ = ack_run
    lock = _hold(ack_file.parent / ".nm-zarr.setup.lock")
    holders.append(lock)
    proc = run(extra_env={"ZARR_SLOTS": "2", "ZARR_SLOT": "0"}, background=True)
    try:
        time.sleep(2.0)
        assert proc.poll() is None, "it did not wait for the setup lock"
        assert qpy_calls() == []  # nothing past setup has run
        lock.kill()
        lock.wait()
        _wait_until(lambda: proc.poll() is not None, "the slot to proceed", 20)
        assert proc.returncode == 0
        assert any("reconcile" in c.split() for c in qpy_calls())
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_the_queue_hears_a_heartbeat_while_a_dataset_converts(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    proc = run(
        extra_env={
            "QPY_NEXT": "nm000276\tv1",
            "ZARR_HEARTBEAT_SECONDS": "1",
            "FAKE_DRIVER_SLEEP": "3.5",
        }
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    beats = _heartbeats(qpy_calls)
    assert 2 <= len(beats) <= 4, qpy_calls()
    assert all(c.endswith("heartbeat nm000276") for c in beats)
    calls = qpy_calls()
    last_beat = max(i for i, c in enumerate(calls) if c == beats[-1])
    assert last_beat < max(i for i, c in enumerate(calls) if " done " in c)


def test_no_heartbeat_is_sent_outside_a_conversion(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    proc = run(extra_env={"ZARR_HEARTBEAT_SECONDS": "1"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _heartbeats(qpy_calls) == []


def test_a_dataset_the_queue_took_back_is_reported(ack_run) -> None:
    run, _, _, _ = ack_run
    proc = run(
        extra_env={
            "QPY_NEXT": "nm000276\tv1",
            "ZARR_HEARTBEAT_SECONDS": "1",
            "FAKE_DRIVER_SLEEP": "2.5",
            "QPY_HEARTBEAT_OUT": "0",
        }
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "no longer lists this dataset as inprogress" in proc.stderr


def _driver_pids(qpy_log: Path) -> list[int]:
    path = Path(str(qpy_log) + ".pids")
    return [int(x) for x in path.read_text().split()] if path.exists() else []


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _wait_until(predicate, what: str, seconds: float = 20.0) -> None:
    import time

    deadline = time.monotonic() + seconds
    while not predicate():
        assert time.monotonic() < deadline, f"timed out waiting for {what}"
        time.sleep(0.05)


@pytest.fixture
def stray_drivers():
    """Fake drivers a test may leave running; killed afterwards."""
    pids: list[int] = []
    yield pids
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def test_the_heartbeat_follows_the_driver_not_the_script(ack_run, stray_drivers) -> None:
    """A script killed with SIGKILL leaves its driver converting, and the driver is
    what the queue row is for: the heartbeat goes on while the driver lives and stops
    when it ends, so the row neither looks abandoned early nor vouches for nothing."""
    import time

    run, qpy_calls, _, qpy_log = ack_run
    proc = run(
        extra_env={
            "QPY_NEXT": "nm000276\tv1",
            "ZARR_HEARTBEAT_SECONDS": "1",
            "FAKE_DRIVER_SLEEP": "6",
        },
        background=True,
    )
    try:
        _wait_until(lambda: _heartbeats(qpy_calls), "the first heartbeat")
        stray_drivers.extend(_driver_pids(qpy_log))
        proc.kill()  # SIGKILL: the script cannot clean up after itself
        proc.wait()
        seen = len(_heartbeats(qpy_calls))
        time.sleep(2.5)
        assert len(_heartbeats(qpy_calls)) > seen, "the heartbeat stopped with the script"
        _wait_until(lambda: not any(_alive(p) for p in stray_drivers), "the driver to end", 15)
        time.sleep(1.5)
        settled = len(_heartbeats(qpy_calls))
        time.sleep(2.5)
        assert len(_heartbeats(qpy_calls)) <= settled + 1, "it kept beating for a dead driver"
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT])
def test_a_signal_to_a_slot_stops_its_driver_and_spends_no_attempt(
    ack_run, stray_drivers, sig
) -> None:
    run, qpy_calls, _, qpy_log = ack_run
    proc = run(
        extra_env={
            "ZARR_SLOTS": "2",
            "ZARR_SLOT": "0",
            "QPY_NEXT": "nm000276\tv1",
            "FAKE_DRIVER_SLEEP": "60",
        },
        background=True,
    )
    try:
        _wait_until(lambda: _driver_pids(qpy_log), "the driver to start")
        drivers = _driver_pids(qpy_log)
        stray_drivers.extend(drivers)
        os.kill(proc.pid, sig)
        _wait_until(lambda: proc.poll() is not None, "the script to exit", 15)
        assert proc.returncode == 143
        _wait_until(lambda: not any(_alive(p) for p in drivers), "the driver to be stopped", 15)
        calls = qpy_calls()
        assert [c for c in calls if " fail " in c or c.split()[-3:-2] == ["fail"]] == []
        assert not any(" done " in c for c in calls)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_stopping_the_tick_stops_every_slots_driver(ack_run, stray_drivers) -> None:
    run, qpy_calls, _, qpy_log = ack_run
    proc = run(
        extra_env={
            "ZARR_SLOTS": "2",
            "QPY_NEXT": "nm000276\tv1;nm000277\tv1",
            "FAKE_DRIVER_SLEEP": "60",
        },
        background=True,
    )
    try:
        _wait_until(lambda: len(_driver_pids(qpy_log)) >= 2, "both slots' drivers to start")
        drivers = _driver_pids(qpy_log)
        stray_drivers.extend(drivers)
        os.kill(proc.pid, signal.SIGTERM)
        _wait_until(lambda: proc.poll() is not None, "the tick to exit", 20)
        _wait_until(lambda: not any(_alive(p) for p in drivers), "the drivers to be stopped", 20)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_one_off_run_sends_no_heartbeat(ack_run) -> None:
    run, qpy_calls, _, _ = ack_run
    proc = run(
        args=["--dataset", "nm000276"],
        extra_env={
            "API_BASE": public_api(),
            "ZARR_HEARTBEAT_SECONDS": "1",
            "FAKE_DRIVER_SLEEP": "2.5",
        },
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _heartbeats(qpy_calls) == []
    assert "inprogress" not in proc.stderr


def test_a_dataset_is_converted_by_one_run_at_a_time(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    holders.append(_hold(state / "dataset-locks" / "nm000276.lock"))
    refused = run(
        args=["--dataset", "nm000276"],
        extra_env={"ZARR_SLOTS": "2", "API_BASE": public_api()},
    )
    assert refused.returncode == 3
    assert "is being converted by another slot or run" in refused.stderr
    assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []
    other = run(
        args=["--dataset", "nm000277"],
        extra_env={"ZARR_SLOTS": "2", "API_BASE": public_api()},
    )
    assert other.returncode == 0, other.stdout + other.stderr
    assert len([c for c in qpy_calls() if c.startswith("DRIVER")]) == 1


def test_a_slot_handed_a_dataset_a_one_off_holds_waits_for_it(ack_run, holders) -> None:
    import time

    run, qpy_calls, ack_file, _ = ack_run
    lock = ack_file.parent / "dataset-locks" / "nm000276.lock"
    holder = _hold(lock)
    holders.append(holder)
    proc = run(
        extra_env={"ZARR_SLOTS": "2", "ZARR_SLOT": "0", "QPY_NEXT": "nm000276\tv1"},
        background=True,
    )
    try:
        time.sleep(2.0)
        assert proc.poll() is None, "it did not wait for the lock"
        assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []
        holder.kill()
        holder.wait()
        _wait_until(lambda: proc.poll() is not None, "the slot to proceed", 20)
        assert proc.returncode == 0
        assert len([c for c in qpy_calls() if c.startswith("DRIVER")]) == 1
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_stats_does_not_start_slots_or_touch_the_clone(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    holders.append(_hold(ack_file.parent / ".nm-zarr.lock"))
    proc = run(args=["--stats"], extra_env={"ZARR_SLOTS": "3"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    calls = qpy_calls()
    assert [c for c in calls if c.endswith(" stats")] != []
    assert not any("reconcile" in c.split() for c in calls)
    assert "starting slot" not in proc.stdout
    assert "[setup]" not in proc.stdout


@pytest.mark.parametrize(
    ("name", "value", "message"),
    [
        ("ZARR_SLOTS", "08", "ZARR_SLOTS must be an integer from 1 to 16"),
        ("ZARR_SLOTS", "010", "ZARR_SLOTS must be an integer from 1 to 16"),
        ("ZARR_SLOT", "01", "ZARR_SLOT must be an integer from 0 to 3"),
        ("ZARR_SLOT", "09", "ZARR_SLOT must be an integer from 0 to 3"),
        ("ZARR_JOBS", "08", "ZARR_JOBS must be a positive integer"),
        ("ZARR_JOBS", "0", "ZARR_JOBS must be a positive integer"),
        ("ZARR_JOBS", "many", "ZARR_JOBS must be a positive integer"),
        ("ZARR_JOBS_PER_SLOT", "x", "ZARR_JOBS_PER_SLOT must be a positive integer"),
        ("ZARR_HEARTBEAT_SECONDS", "0", "ZARR_HEARTBEAT_SECONDS must be a positive integer"),
        ("ZARR_HEARTBEAT_SECONDS", "abc", "ZARR_HEARTBEAT_SECONDS must be a positive integer"),
        ("ZARR_HEARTBEAT_SECONDS", "05", "ZARR_HEARTBEAT_SECONDS must be a positive integer"),
    ],
)
def test_a_count_that_is_not_a_plain_decimal_stops_the_script(
    dirs: tuple[Path, Path], name: str, value: str, message: str
) -> None:
    zarr_base, home = dirs
    proc = run_script(["--print-config"], zarr_base, home, {name: value})
    assert proc.returncode == 1
    assert message in proc.stderr
    assert proc.stdout == ""
    assert tree_entries(zarr_base) == []


def test_the_slot_command_names_the_bash_that_started_the_tick() -> None:
    # `bash` from PATH could be an older one that fails the version check in every
    # child; the running interpreter is known to pass it.
    assert '"${BASH:-bash}" "$SCRIPT_PATH"' in SCRIPT.read_text()


# ---------------------------------------------------------------------------
# Stopping a slot: every wait it can be in, and what a stop must not throw away
# ---------------------------------------------------------------------------

SLOW_TERMINAL_CURL = """#!/bin/sh
# The terminal callback posts its body from a file (`--data @file`); that one is slow, so a
# test can stop the script while it is in it. The "converting" post, with an inline body,
# is not.
for a in "$@"; do
  case "$a" in @*) touch "$CURL_SLOW_MARK"; sleep 4 ;; esac
done
exit 0
"""


def _stop_and_wait(proc: subprocess.Popen, sig=signal.SIGTERM, seconds: float = 20.0) -> None:
    os.kill(proc.pid, sig)
    _wait_until(lambda: proc.poll() is not None, "the slot to exit", seconds)


def test_a_stop_reaches_the_drivers_children_too(ack_run, stray_drivers) -> None:
    run, _, _, qpy_log = ack_run
    proc = run(
        extra_env={
            "ZARR_SLOTS": "2",
            "ZARR_SLOT": "0",
            "QPY_NEXT": "nm000276\tv1",
            "FAKE_DRIVER_SLEEP": "60",
            "FAKE_DRIVER_CHILD": "1",
        },
        background=True,
    )
    children_file = Path(str(qpy_log) + ".childpids")
    try:
        _wait_until(
            lambda: children_file.exists() and children_file.read_text().strip(),
            "the driver's child",
        )
        children = [int(x) for x in children_file.read_text().split()]
        stray_drivers.extend(children)
        stray_drivers.extend(_driver_pids(qpy_log))
        _stop_and_wait(proc)
        _wait_until(lambda: not any(_alive(p) for p in children), "the child to stop", 10)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_the_slot_waits_for_a_driver_that_is_slow_to_stop(ack_run, stray_drivers) -> None:
    """`wait` returns early when the signal is trapped; the slot must wait again until
    the driver is really gone, or it moves on (and exits) while it is still running."""
    run, _, _, qpy_log = ack_run
    proc = run(
        extra_env={
            "ZARR_SLOTS": "2",
            "ZARR_SLOT": "0",
            "QPY_NEXT": "nm000276\tv1",
            "FAKE_DRIVER_SLEEP": "60",
            "FAKE_DRIVER_TERM_DELAY": "1.5",
        },
        background=True,
    )
    try:
        _wait_until(lambda: _driver_pids(qpy_log), "the driver to start")
        stray_drivers.extend(_driver_pids(qpy_log))
        import time

        time.sleep(0.5)  # let the fake driver install its handler
        _stop_and_wait(proc)
        assert Path(str(qpy_log) + ".exited").exists(), "the slot exited before its driver had"
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_driver_outlives_a_killed_script_and_keeps_its_dataset_locked(
    ack_run, stray_drivers
) -> None:
    """The lock is on a descriptor the driver inherits: kill -9 the script and the dataset
    stays locked for as long as the driver converts, and not a moment longer (the
    heartbeat that outlives the script must not hold it)."""
    run, _, _, qpy_log = ack_run
    common = {"ZARR_SLOTS": "2", "API_BASE": public_api()}
    proc = run(
        extra_env={
            **common,
            "ZARR_SLOT": "0",
            "QPY_NEXT": "nm000276\tv1",
            "FAKE_DRIVER_SLEEP": "5",
            "ZARR_HEARTBEAT_SECONDS": "300",
        },
        background=True,
    )
    try:
        _wait_until(lambda: _driver_pids(qpy_log), "the driver to start")
        drivers = _driver_pids(qpy_log)
        stray_drivers.extend(drivers)
        proc.kill()
        proc.wait()
        assert any(_alive(p) for p in drivers)
        refused = run(
            args=["--dataset", "nm000276"], extra_env={**common, "FAKE_DRIVER_SLEEP": "0"}
        )
        assert refused.returncode == 3, refused.stdout + refused.stderr
        assert "is being converted by another slot or run" in refused.stderr
        _wait_until(lambda: not any(_alive(p) for p in drivers), "the driver to finish", 15)
        free = run(args=["--dataset", "nm000276"], extra_env={**common, "FAKE_DRIVER_SLEEP": "0"})
        assert free.returncode == 0, free.stdout + free.stderr
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_stop_is_answered_while_waiting_for_the_setup_lock(ack_run, holders) -> None:
    import time

    run, qpy_calls, ack_file, _ = ack_run
    holders.append(_hold(ack_file.parent / ".nm-zarr.setup.lock"))
    proc = run(extra_env={"ZARR_SLOTS": "2", "ZARR_SLOT": "0"}, background=True)
    try:
        time.sleep(1.5)
        assert proc.poll() is None
        _stop_and_wait(proc, seconds=15)
        assert proc.returncode == 143
        assert qpy_calls() == []
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_stop_is_answered_while_waiting_behind_a_one_off(ack_run, holders) -> None:
    import time

    run, qpy_calls, ack_file, _ = ack_run
    holders.append(_hold(ack_file.parent / "dataset-locks" / "nm000276.lock"))
    proc = run(
        extra_env={"ZARR_SLOTS": "2", "ZARR_SLOT": "0", "QPY_NEXT": "nm000276\tv1"},
        background=True,
    )
    try:
        _wait_until(lambda: any("reconcile" in c.split() for c in qpy_calls()), "the drain")
        time.sleep(1.5)
        assert proc.poll() is None
        _stop_and_wait(proc, seconds=15)
        assert proc.returncode == 143
        assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_slot_waiting_behind_a_one_off_keeps_its_claim_alive(ack_run, holders) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    holder = _hold(ack_file.parent / "dataset-locks" / "nm000276.lock")
    holders.append(holder)
    proc = run(
        extra_env={
            "ZARR_SLOTS": "2",
            "ZARR_SLOT": "0",
            "QPY_NEXT": "nm000276\tv1",
            "ZARR_HEARTBEAT_SECONDS": "1",
        },
        background=True,
    )
    try:
        _wait_until(lambda: _heartbeats(qpy_calls), "a heartbeat while it waits", 25)
        assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []
        holder.kill()
        holder.wait()
        _wait_until(lambda: proc.poll() is not None, "the slot to finish", 25)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_stop_after_the_driver_has_finished_loses_nothing(ack_run, tmp_path: Path) -> None:
    """The terminal callback is the slow part: a stop that lands in it must not abandon
    the bookkeeping (`qpy done`, the scratch clean-up) of days of conversion."""
    run, qpy_calls, ack_file, _ = ack_run
    slow = tmp_path / "slowbin"
    slow.mkdir()
    _write_exec(slow / "curl", SLOW_TERMINAL_CURL)
    mark = tmp_path / "curl-slow-mark"
    path = os.pathsep.join([str(slow), str(tmp_path / "fakebin"), os.environ.get("PATH", "")])
    proc = run(
        extra_env={
            "PATH": path,
            "CURL_SLOW_MARK": str(mark),
            "NEMAR_WEBHOOK_TOKEN": "t",
            "ZARR_CALLBACK_URL": WEBHOOK_URL,
            "QPY_NEXT": "nm000276\tv1",
            "FAKE_DRIVER_CALLBACK": json.dumps({"dataset_id": "nm000276", "status": "ready"}),
        },
        background=True,
    )
    try:
        _wait_until(mark.exists, "the terminal callback to start")
        _stop_and_wait(proc, seconds=20)
        assert proc.returncode == 143
        calls = qpy_calls()
        assert any(c.split()[-4:-3] == ["done"] or " done " in c for c in calls), calls
        scratch = ack_file.parent.parent / "zarr-scratch"
        assert not (scratch / "nm000276").exists()
        assert not (scratch / "nm000276.callback.json").exists()
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


@pytest.mark.parametrize(
    ("change", "stops"),
    [("signed", True), ("unsigned", False), ("untagged", False)],
)
def test_a_slot_stops_for_a_signed_newer_deploy_tag_and_for_nothing_else(
    ack_run, deploy_keys, change: str, stops: bool
) -> None:
    """A drain stops at a dataset boundary only for a deploy tag above the one it
    started on that VERIFIES. A new commit, or an unsigned tag, would only stop a
    backfill to have the next run refuse to deploy it. Another slot's setup()
    moving the shared clone must not hide the signed one: the comparison is with
    the tag this drain started on."""
    run, qpy_calls, ack_file, qpy_log = ack_run
    state = ack_file.parent
    upstream = state.parent.parent / "nemarOrg" / "nemar-cli"
    clone = state / "nemar-cli"
    proc = run(
        extra_env={
            "ZARR_SLOTS": "2",
            "ZARR_SLOT": "0",
            "FAKE_DRIVER_SLEEP": "3",
            "QPY_NEXT": "nm000001\tv1;nm000002\tv1",
        },
        background=True,
    )
    try:
        _wait_until(lambda: _driver_pids(qpy_log), "the first driver to start")
        new = commit_marker(upstream, "# origin moves on")
        if change == "signed":
            sign_tag(upstream, "deploy/v1.1.0", new, deploy_keys["trusted"])
            # ...and another slot's setup() brings the shared clone up to it.
            _git(
                clone,
                "fetch",
                "-q",
                "--no-tags",
                "origin",
                "+refs/tags/deploy/*:refs/deploy-incoming/*",
            )
            _git(clone, "reset", "-q", "--hard", new)
        elif change == "unsigned":
            unsigned_tag(upstream, "deploy/v1.1.0", new)
        _wait_until(lambda: proc.poll() is not None, "the slot to finish", 30)
        assert proc.returncode == 0
        drivers = [c for c in qpy_calls() if c.startswith("DRIVER")]
        assert len(drivers) == (1 if stops else 2), qpy_calls()
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_the_slots_are_started_with_the_bash_that_started_the_tick(ack_run, tmp_path: Path) -> None:
    """`bash` from PATH could be an older one that fails the version check in every child.
    A stand-in first on PATH runs the tick itself and fails any slot that reaches it."""
    run, qpy_calls, _, _ = ack_run
    real = shutil.which("bash")
    bin_dir = tmp_path / "wrongbash"
    bin_dir.mkdir()
    log = tmp_path / "wrong-bash.log"
    stand_in = (
        "#!/bin/sh\n"
        f'if [ -n "$ZARR_SLOT" ]; then echo "$ZARR_SLOT" >> {shlex.quote(str(log))}; exit 97; fi\n'
        f'exec {shlex.quote(str(real))} "$@"\n'
    )
    _write_exec(bin_dir / "bash", stand_in)
    path = os.pathsep.join([str(bin_dir), str(tmp_path / "fakebin"), os.environ.get("PATH", "")])
    proc = run(extra_env={"PATH": path, "ZARR_SLOTS": "2"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert not log.exists(), "a slot was started with `bash` from PATH"
    assert _reconciles(qpy_calls) == 2


@pytest.mark.parametrize(
    ("args", "env"),
    [
        (["--limit", "08"], {}),
        (["--limit", "abc"], {}),
        ([], {"ZARR_LIMIT": "010"}),
        (["--limit", "-1"], {}),
    ],
)
def test_a_limit_that_is_not_a_plain_count_stops_the_script(
    dirs: tuple[Path, Path], args: list[str], env: dict[str, str]
) -> None:
    zarr_base, home = dirs
    proc = run_script([*args, "--print-config"], zarr_base, home, env)
    assert proc.returncode == 1
    assert "must be a non-negative integer" in proc.stderr
    assert tree_entries(zarr_base) == []


def test_a_zero_limit_still_means_no_limit(dirs: tuple[Path, Path]) -> None:
    assert _config(dirs, "--limit", "0")["LIMIT"] == "0"
    assert _config(dirs, "--limit", "12")["LIMIT"] == "12"


def test_a_dataset_lock_that_cannot_be_opened_is_reported_as_that(ack_run) -> None:
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent
    (state / "dataset-locks").parent.mkdir(parents=True, exist_ok=True)
    # A file where the lock directory should be: mkdir -p and the open both fail.
    (state / "dataset-locks").write_text("not a directory")
    proc = run(
        args=["--dataset", "nm000276"],
        extra_env={"ZARR_SLOTS": "2", "API_BASE": public_api()},
    )
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "cannot open its dataset lock" in proc.stderr
    assert "is being converted" not in proc.stderr
    assert [c for c in qpy_calls() if c.startswith("DRIVER")] == []


# ---------------------------------------------------------------------------
# The processing host deploys only owner-signed tags (#1379). setup() runs for
# real against a real local origin: real git, real ssh-keygen signatures, the
# anchor at its default path under the test's HOME.
# ---------------------------------------------------------------------------


@pytest.fixture
def deploy(ack_run, tmp_path: Path, deploy_keys):
    run, qpy_calls, ack_file, _ = ack_run
    state = ack_file.parent

    class Deploy:
        upstream = tmp_path / "nemarOrg" / "nemar-cli"
        clone = state / "nemar-cli"
        state_dir = state
        deployed = state / ".zarr-deployed"
        uv_log = tmp_path / "uv.log"
        trust_file = tmp_path / "home" / ".config" / "nemar" / "zarr-deploy-allowed-signers"
        keys = deploy_keys
        first = _git(tmp_path / "nemarOrg" / "nemar-cli", "rev-parse", "deploy/v1.0.0^{commit}")

        def head(self) -> str:
            return _git(self.clone, "rev-parse", "HEAD")

        def record(self, name: str) -> str:
            """The `.zarr-deployed` line for origin's current tag `name`."""
            obj = _git(self.upstream, "rev-parse", f"refs/tags/{name}")
            return f"{name} {obj} {_git(self.upstream, 'rev-parse', f'{name}^{{commit}}')}\n"

    d = Deploy()
    d.run, d.qpy_calls = run, qpy_calls
    return d


def _drivers(d) -> list[str]:
    return [c for c in d.qpy_calls() if c.startswith("DRIVER")]


def _error_lines(proc) -> list[str]:
    return [ln for ln in proc.stderr.splitlines() if "ERROR:" in ln]


def test_a_signed_newer_deploy_tag_deploys(deploy) -> None:
    new = commit_marker(deploy.upstream, "# a reviewed change")
    sign_tag(deploy.upstream, "deploy/v1.1.0", new, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == new
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.1.0")
    assert deploy.record("deploy/v1.1.0").split()[2] == new
    # The install ran after the checkout, on the verified commit's pins.
    assert "# a reviewed change" in deploy.uv_log.read_text()


@pytest.mark.parametrize(
    "absurd_name",
    [
        # Wraps to 1.0.0: below the record, so it would only be refused as a downgrade.
        "deploy/v18446744073709551617.0.0",
        # Wraps to 2.0.0: above the record, so it would deploy and block every later tag.
        "deploy/v18446744073709551618.0.0",
        # Ten digits: the first length past the bound.
        "deploy/v1000000000.0.0",
    ],
)
def test_a_signed_deploy_tag_with_an_overlong_field_never_deploys(deploy, absurd_name: str) -> None:
    """A version field of more than nine digits wraps in bash arithmetic, so the host
    ignores such a tag (the release workflow never signs one), names it, and a later
    ordinary tag still deploys."""
    new = commit_marker(deploy.upstream, "# a reviewed change")
    sign_tag(deploy.upstream, "deploy/v1.1.0", new, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.1.0")

    absurd = commit_marker(deploy.upstream, "# an overlong version")
    sign_tag(deploy.upstream, absurd_name, absurd, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == new
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.1.0")
    assert f"WARN: {absurd_name} ignored: a version field of more than nine digits" in proc.stderr

    # --verify-deploy names it too, on stderr only: it writes nothing a run reads.
    log = deploy.state_dir / ".nm-zarr.log"
    log_before = log.read_bytes()
    proc = deploy.run(args=["--verify-deploy"])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert f"WARN: {absurd_name} ignored: a version field of more than nine digits" in proc.stderr
    assert "No such file" not in proc.stderr
    assert f"verdict: the next run deploys deploy/v1.1.0 {new}" in proc.stdout
    assert log.read_bytes() == log_before

    later = commit_marker(deploy.upstream, "# the next release")
    sign_tag(deploy.upstream, "deploy/v1.2.0", later, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == later
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.2.0")


def test_a_signed_deploy_tag_with_a_nine_digit_field_deploys(deploy) -> None:
    """Nine digits is the bound itself, the largest field the release workflow signs."""
    top = commit_marker(deploy.upstream, "# the largest signable version")
    sign_tag(deploy.upstream, "deploy/v999999999.0.0", top, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == top
    assert deploy.deployed.read_text() == deploy.record("deploy/v999999999.0.0")
    assert "ignored: a version field" not in proc.stderr


def test_a_second_signer_listed_in_the_anchor_deploys_and_an_unlisted_one_does_not(
    deploy,
) -> None:
    """The anchor may list more than one signer (ADR "The release workflow signs the
    processing host's deploy tag": the owner's key and the release workflow's). A tag
    signed by either listed key deploys; listing a second key trusts no third one."""
    ci_pub = deploy.keys["ci"].with_suffix(".pub").read_text().strip()
    by_ci = commit_marker(deploy.upstream, "# signed by the release workflow")
    sign_tag(deploy.upstream, "deploy/v1.1.0", by_ci, deploy.keys["ci"])

    # Not listed yet: the second key is a stranger's, and the host stays where it is.
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == deploy.first
    named = [ln for ln in _error_lines(proc) if "deploy/v1.1.0" in ln]
    assert len(named) == 1 and "rejected: unknown signer" in named[0], proc.stderr

    # Listed the way sign-deploy-tag.sh lists it for its own check: limited to git
    # signatures. Such a line is counted as a signer and verifies a tag.
    with deploy.trust_file.open("a") as anchor:
        anchor.write(f'# the release workflow\'s key\nnemar-cli-ci namespaces="git" {ci_pub}\n')
    out = deploy.run(args=["--verify-deploy"]).stdout
    assert "signers: 2" in out
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == by_ci
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.1.0")

    # The owner's key still signs (a rollback, or a release CI did not sign)...
    by_owner = commit_marker(deploy.upstream, "# signed by the owner")
    sign_tag(deploy.upstream, "deploy/v1.2.0", by_owner, deploy.keys["trusted"])
    # ...and a key in neither line is refused under the two-signer anchor.
    attack = commit_marker(deploy.upstream)
    sign_tag(deploy.upstream, "deploy/v2.0.0", attack, deploy.keys["unknown"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == by_owner
    assert not clone_has(deploy.clone, MARKER)
    named = [ln for ln in _error_lines(proc) if "deploy/v2.0.0" in ln]
    assert len(named) == 1 and "rejected: unknown signer" in named[0], proc.stderr
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.2.0")


def test_a_refused_tag_the_host_never_held_can_be_replaced_on_origin(deploy) -> None:
    """A tag the host refused was never held and never recorded, so the same name
    signed again by a listed key is a first sight of it, not a `rewritten` tag. This
    is how a tag pushed by a signer the anchor does not list is cleared: delete it on
    origin, sign the name by hand."""
    new = commit_marker(deploy.upstream, "# a release")
    sign_tag(deploy.upstream, "deploy/v1.1.0", new, deploy.keys["ci"])  # not in the anchor
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == deploy.first
    assert "rejected: unknown signer" in proc.stderr
    assert _git(deploy.clone, "tag", "-l", "deploy/v1.1.0") == ""  # never held

    _git(deploy.upstream, "tag", "-d", "deploy/v1.1.0")
    sign_tag(deploy.upstream, "deploy/v1.1.0", new, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == new
    assert "rewritten" not in proc.stderr, proc.stderr
    assert [ln for ln in _error_lines(proc) if "rejected" in ln] == [], proc.stderr
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.1.0")


def test_removing_a_signer_from_the_anchor_stops_a_host_deployed_on_its_tag(deploy) -> None:
    """Revocation is the owner's, on the host: the deployed tag is judged again on
    every run, so a host on a tag whose signer left the anchor refuses to convert
    until a higher tag signed by a listed key exists."""
    owner_line = deploy.trust_file.read_text()
    ci_pub = deploy.keys["ci"].with_suffix(".pub").read_text().strip()
    deploy.trust_file.write_text(owner_line + f"nemar-cli-ci {ci_pub}\n")
    by_ci = commit_marker(deploy.upstream, "# signed by the release workflow")
    sign_tag(deploy.upstream, "deploy/v1.1.0", by_ci, deploy.keys["ci"])
    assert deploy.run().returncode == 0
    assert deploy.head() == by_ci

    deploy.trust_file.write_text(owner_line)
    calls = list(deploy.qpy_calls())
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert deploy.qpy_calls() == calls  # the queue is untouched

    by_owner = commit_marker(deploy.upstream, "# signed by the owner")
    sign_tag(deploy.upstream, "deploy/v1.2.0", by_owner, deploy.keys["trusted"])
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == by_owner


def test_a_merged_commit_without_a_signed_tag_never_reaches_the_host(deploy) -> None:
    """The attack #1379 names: a commit lands on main (a compromised account, an
    admin bypass, a review miss) touching the driver, this script and the pins.
    Before #1379 setup() reset to origin/main and ran it within the hour."""
    attack = commit_marker(deploy.upstream)
    assert _git(deploy.upstream, "rev-parse", "main") == attack
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == deploy.first
    assert not clone_has(deploy.clone, MARKER)
    seen = deploy.uv_log.read_text()
    assert "biosigio-stub" in seen  # the install ran, on the verified pins...
    assert MARKER not in seen  # ...and never on the merged ones
    assert len(_drivers(deploy)) == 1
    assert deploy.deployed.read_text() == deploy.record("deploy/v1.0.0")


@pytest.mark.parametrize(
    ("how", "reason"),
    [
        ("unsigned", "unsigned;"),
        # The reason carries verify-tag's own first line, so a tooling gap and a
        # stranger's key read differently.
        ("unknown", "unknown signer (No principal matched"),
        ("lightweight", "unsigned;"),
    ],
)
def test_a_newer_tag_that_does_not_verify_is_reported_and_the_drain_runs_on(
    deploy, how: str, reason: str
) -> None:
    attack = commit_marker(deploy.upstream)
    if how == "unsigned":  # shaped like auto-tag's: annotated, by the bot, unsigned
        unsigned_tag(deploy.upstream, "deploy/v2.0.0", attack)
    elif how == "unknown":
        sign_tag(deploy.upstream, "deploy/v2.0.0", attack, deploy.keys["unknown"])
    else:
        _git(deploy.upstream, "tag", "deploy/v2.0.0", attack)
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == deploy.first
    assert not clone_has(deploy.clone, MARKER)
    named = [ln for ln in _error_lines(proc) if "deploy/v2.0.0" in ln]
    assert len(named) == 1, proc.stderr
    assert f"rejected: {reason}" in named[0] and attack in named[0]
    assert len(_drivers(deploy)) == 1


def test_a_signed_tag_object_pushed_under_another_name_is_refused(deploy, tmp_path) -> None:
    """verify-tag checks the signature, not the ref name: an old signed
    deploy/v1.0.0 object pushed as deploy/v9.0.0 verifies, and would deploy
    whatever commit that old tag named."""
    attack = commit_marker(deploy.upstream)
    author = tmp_path / "author"
    subprocess.run(
        ["git", "clone", "-q", str(deploy.upstream), str(author)], check=True, env=GIT_ENV
    )
    sign_tag(author, "deploy/v1.0.0", attack, deploy.keys["trusted"])
    obj = _git(author, "rev-parse", "refs/tags/deploy/v1.0.0")
    _git(author, "push", "-q", "origin", f"{obj}:refs/tags/deploy/v9.0.0")
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == deploy.first
    named = [ln for ln in _error_lines(proc) if "deploy/v9.0.0" in ln]
    assert len(named) == 1 and "rejected: name mismatch;" in named[0], proc.stderr


def test_a_tag_below_the_deployed_one_is_refused_as_a_downgrade(deploy) -> None:
    """With v2 deployed and its tag object gone from the host (the tag deleted on
    both sides and the object collected), the old signed v1 is still there to fall
    back to. Nothing verifies at or above v2, so the run refuses; it never rolls the
    host back to v1."""
    v2 = commit_marker(deploy.upstream, "# release two")
    sign_tag(deploy.upstream, "deploy/v2.0.0", v2, deploy.keys["trusted"])
    assert deploy.run().returncode == 0
    recorded = deploy.record("deploy/v2.0.0")
    assert deploy.deployed.read_text() == recorded
    _git(deploy.upstream, "tag", "-d", "deploy/v2.0.0")
    _git(deploy.clone, "tag", "-d", "deploy/v2.0.0")
    _git(deploy.clone, "update-ref", "-d", "refs/deploy-incoming/v2.0.0")
    _git(deploy.clone, "gc", "-q", "--prune=now")
    assert (
        subprocess.run(
            ["git", "-C", str(deploy.clone), "cat-file", "-e", recorded.split()[1]],
            env=GIT_ENV,
            check=False,
        ).returncode
        != 0
    ), "the recorded tag object is still in the clone"
    calls_before = len(deploy.qpy_calls())
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert deploy.head() == v2
    assert deploy.deployed.read_text() == recorded
    assert any("deploy/v1.0.0" in ln and "downgrade" in ln for ln in _error_lines(proc)), (
        proc.stderr
    )
    assert len(deploy.qpy_calls()) == calls_before


@pytest.mark.parametrize("replacement", ["unsigned", "owner-signed, another commit"])
def test_a_rewritten_deploy_tag_neither_moves_nor_halts_the_host(deploy, replacement: str) -> None:
    """A writer deletes the deployed tag on origin and pushes another object under
    the same name. The host holds its tag immutable: the new object is refused as
    `rewritten` and the run converts on the recorded commit."""
    v2 = commit_marker(deploy.upstream, "# release two")
    sign_tag(deploy.upstream, "deploy/v2.0.0", v2, deploy.keys["trusted"])
    assert deploy.run().returncode == 0
    recorded = deploy.record("deploy/v2.0.0")
    other = commit_marker(deploy.upstream, "# another commit")
    _git(deploy.upstream, "tag", "-d", "deploy/v2.0.0")
    if replacement == "unsigned":
        unsigned_tag(deploy.upstream, "deploy/v2.0.0", other)
    else:
        sign_tag(deploy.upstream, "deploy/v2.0.0", other, deploy.keys["trusted"])
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == v2
    assert deploy.deployed.read_text() == recorded
    named = [ln for ln in _error_lines(proc) if "deploy tag deploy/v2.0.0 " in ln]
    assert len(named) == 1 and "rejected: rewritten;" in named[0] and other in named[0], proc.stderr
    # The held tag is still the verified object, not origin's.
    assert _git(deploy.clone, "rev-parse", "refs/tags/deploy/v2.0.0") == recorded.split()[1]
    assert len(_drivers(deploy)) == 1


def test_a_deleted_deploy_tag_changes_nothing_and_verify_deploy_says_so(deploy) -> None:
    """Deleting the deployed tag on origin neither rolls the host back nor halts it,
    and --verify-deploy names exactly what the run then deploys."""
    v2 = commit_marker(deploy.upstream, "# release two")
    sign_tag(deploy.upstream, "deploy/v2.0.0", v2, deploy.keys["trusted"])
    assert deploy.run().returncode == 0
    _git(deploy.upstream, "tag", "-d", "deploy/v2.0.0")
    report = deploy.run(args=["--verify-deploy"])
    assert report.returncode == 0, report.stdout + report.stderr
    verdict = [ln for ln in report.stdout.splitlines() if ln.startswith("verdict:")]
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == v2
    assert verdict == [f"verdict: the next run deploys deploy/v2.0.0 {deploy.head()}"], (
        report.stdout
    )


def test_an_unreadable_record_stops_the_run_and_verify_deploy_says_so(deploy) -> None:
    v2 = commit_marker(deploy.upstream, "# release two")
    sign_tag(deploy.upstream, "deploy/v2.0.0", v2, deploy.keys["trusted"])
    assert deploy.run().returncode == 0
    _git(deploy.upstream, "tag", "-d", "deploy/v2.0.0")  # only v1 signed on origin
    deploy.deployed.write_text("garbage\n")
    calls_before = len(deploy.qpy_calls())
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert "is not one '<tag> <tag object> <commit>' line" in proc.stderr
    assert deploy.head() == v2
    assert len(deploy.qpy_calls()) == calls_before
    report = deploy.run(args=["--verify-deploy"])
    assert report.returncode == 77, report.stdout + report.stderr
    assert f"deployed: unreadable ({deploy.deployed})" in report.stdout
    assert deploy.deployed.read_text() == "garbage\n"


@pytest.mark.parametrize(
    "anchor", ["missing", "empty", "inside the clone", "relative", "symlink into the clone"]
)
def test_no_usable_anchor_stops_before_any_checkout_or_queue_call(deploy, anchor: str) -> None:
    new = commit_marker(deploy.upstream, "# a signed change")
    sign_tag(deploy.upstream, "deploy/v1.1.0", new, deploy.keys["trusted"])
    env = {"QPY_NEXT": "nm000001\tv1"}
    if anchor == "missing":
        deploy.trust_file.unlink()
    elif anchor == "empty":
        deploy.trust_file.write_text("# nobody\n")
    elif anchor == "inside the clone":
        inside = deploy.clone / "allowed-signers"
        inside.write_text(deploy.trust_file.read_text())
        env["ZARR_TRUST_FILE"] = str(inside)
    elif anchor == "relative":
        # Checked against the script's cwd, opened by git relative to the clone.
        env["ZARR_TRUST_FILE"] = os.path.relpath(deploy.trust_file, os.getcwd())
        assert Path(env["ZARR_TRUST_FILE"]).resolve() == deploy.trust_file.resolve()
    else:
        # The default path is a symlink to a file the clone holds.
        inside = deploy.clone / "allowed-signers"
        inside.write_text(deploy.trust_file.read_text())
        deploy.trust_file.unlink()
        deploy.trust_file.symlink_to(inside)
    proc = deploy.run(extra_env=env)
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert deploy.head() == deploy.first
    assert not deploy.deployed.exists()
    assert deploy.qpy_calls() == []


def test_no_verified_tag_on_the_first_run_after_the_release_stops_the_run(deploy) -> None:
    """The first run of the release that carries #1379: the old script left the
    clone at origin/main, and the owner has not signed a deploy tag yet."""
    for repo in (deploy.upstream, deploy.clone):
        _git(repo, "tag", "-d", "deploy/v1.0.0")
    head = commit_marker(deploy.upstream, "# main moves on")
    _git(deploy.clone, "fetch", "-q", "origin")
    _git(deploy.clone, "reset", "-q", "--hard", "origin/main")
    proc = deploy.run(extra_env={"QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert "no deploy/vX.Y.Z tag verifies" in proc.stderr
    assert deploy.head() == head
    assert deploy.qpy_calls() == []
    assert not deploy.deployed.exists()


WATCH_SSH_KEYGEN = """#!/bin/sh
# Real ssh-keygen; at its first signature check it records whether the new clone
# already has a working tree, which only an unverified checkout could have made.
case " $* " in
  *" verify "*)
    if [ ! -e "$WATCH_LOG" ]; then
      if [ -e "$WATCH_DIR/scripts" ]; then echo present > "$WATCH_LOG"; else echo absent > "$WATCH_LOG"; fi
    fi
    ;;
esac
exec "$REAL_SSH_KEYGEN" "$@"
"""


@pytest.mark.parametrize("signed", [True, False])
def test_a_new_node_checks_out_only_a_verified_commit(deploy, tmp_path, signed: bool) -> None:
    fresh = deploy.state_dir / "fresh-clone"
    # main is past the deployed tag, so a clone that checked out its default branch
    # would hold the merged commit before anything was verified.
    commit_marker(deploy.upstream)
    if not signed:
        unsigned_tag(deploy.upstream, "deploy/v1.0.0", deploy.first)
    watch_bin = tmp_path / "watchbin"
    watch_bin.mkdir()
    _write_exec(watch_bin / "ssh-keygen", WATCH_SSH_KEYGEN)
    watch_log = tmp_path / "watch.log"
    path = os.pathsep.join([str(watch_bin), str(tmp_path / "fakebin"), os.environ.get("PATH", "")])
    proc = deploy.run(
        extra_env={
            "ZARR_DRIVER_REPO": str(fresh),
            "ZARR_DRIVER_URL": str(deploy.upstream),
            "PATH": path,
            "REAL_SSH_KEYGEN": shutil.which("ssh-keygen") or "ssh-keygen",
            "WATCH_DIR": str(fresh),
            "WATCH_LOG": str(watch_log),
        }
    )
    if signed:
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert watch_log.read_text().strip() == "absent"
        assert _git(fresh, "rev-parse", "HEAD") == deploy.first
        assert (fresh / "scripts" / "zarr" / "generate_zarr.py").exists()
        assert not clone_has(fresh, MARKER)
    else:
        assert proc.returncode == 77, proc.stdout + proc.stderr
        assert not (fresh / "scripts").exists()
        assert not fresh.exists()
        assert deploy.qpy_calls() == []


def test_test_mode_deploys_deploy_dev_tags(deploy) -> None:
    dev = commit_marker(deploy.upstream, "# on dev")
    sign_tag(deploy.upstream, "deploy-dev/v2.0.0", dev, deploy.keys["trusted"])
    prod = commit_marker(deploy.upstream, "# released")
    sign_tag(deploy.upstream, "deploy/v3.0.0", prod, deploy.keys["trusted"])
    proc = deploy.run(args=["--test"])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == dev
    test_state = deploy.state_dir.parent / "zarr-state-test"
    assert (test_state / ".zarr-deployed").read_text() == deploy.record("deploy-dev/v2.0.0")
    assert deploy.record("deploy-dev/v2.0.0").split()[2] == dev
    assert not deploy.deployed.exists()


def test_a_branch_ref_is_refused_unless_the_owner_opts_out_of_verification(deploy) -> None:
    attack = commit_marker(deploy.upstream)
    proc = deploy.run(extra_env={"ZARR_DRIVER_REF": "main", "QPY_NEXT": "nm000001\tv1"})
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert "ZARR_DRIVER_REF=main" in proc.stderr
    assert deploy.head() == deploy.first
    assert deploy.qpy_calls() == []

    proc = deploy.run(
        extra_env={
            "ZARR_DRIVER_REF": "main",
            "ZARR_DEPLOY_UNVERIFIED": "1",
            "QPY_NEXT": "nm000001\tv1",
        }
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == attack
    assert any(
        "WARN:" in ln and "ZARR_DEPLOY_UNVERIFIED=1" in ln for ln in proc.stderr.splitlines()
    )
    assert len(_drivers(deploy)) == 1


def test_verify_deploy_reports_and_changes_nothing(deploy, tmp_path) -> None:
    assert deploy.run().returncode == 0
    attack = commit_marker(deploy.upstream)
    unsigned_tag(deploy.upstream, "deploy/v2.0.0", attack)
    good = commit_marker(deploy.upstream, "# signed")
    sign_tag(deploy.upstream, "deploy/v1.5.0", good, deploy.keys["trusted"])

    def snapshot() -> tuple:
        git_dir = deploy.clone / ".git"
        return (
            (git_dir / "HEAD").read_bytes(),
            deploy.head(),
            _git(deploy.clone, "for-each-ref"),
            (git_dir / "index").read_bytes(),
            deploy.deployed.read_bytes(),
        )

    before, calls = snapshot(), list(deploy.qpy_calls())
    scratch = tmp_path / "vd-tmp"
    scratch.mkdir()
    proc = deploy.run(args=["--verify-deploy"], extra_env={"TMPDIR": str(scratch)})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    out = proc.stdout
    assert f"anchor: {deploy.trust_file}" in out
    assert "signers: 1" in out
    v1_obj = _git(deploy.upstream, "rev-parse", "refs/tags/deploy/v1.0.0")
    assert f"deployed: deploy/v1.0.0 {deploy.first} (tag object {v1_obj})" in out
    assert f"newest valid: deploy/v1.5.0 {good}" in out
    assert f"rejected: deploy/v2.0.0 {attack} unsigned" in out
    assert f"verdict: the next run deploys deploy/v1.5.0 {good}" in out
    assert snapshot() == before
    assert deploy.qpy_calls() == calls
    assert list(scratch.iterdir()) == []


def test_verify_deploy_refuses_a_clone_whose_origin_a_run_refuses(deploy, tmp_path) -> None:
    """A clone whose origin is not nemarOrg/nemar-cli is refused by a run with
    exit 1, so --verify-deploy says so, exits 1 too, and fetches nothing from
    that origin. The other
    path reaches the same repository through a symlink, so everything else about
    the report would pass. Revert check: on the epic branch the report says the
    next run deploys deploy/v1.0.0, exit 0."""
    assert deploy.run().returncode == 0
    elsewhere = tmp_path / "someone-else" / "driver"
    elsewhere.parent.mkdir()
    elsewhere.symlink_to(deploy.upstream)
    _git(deploy.clone, "remote", "set-url", "origin", str(elsewhere))
    refs = _git(deploy.clone, "for-each-ref")
    report = deploy.run(args=["--verify-deploy"])
    assert report.returncode == 1, report.stdout + report.stderr
    assert f"origin problem: {deploy.clone} points at '{elsewhere}'" in report.stdout
    verdict = [ln for ln in report.stdout.splitlines() if ln.startswith("verdict:")]
    assert verdict == ["verdict: the next run refuses to run (exit 1)"], report.stdout
    assert _git(deploy.clone, "for-each-ref") == refs
    # The run refuses the same clone for the same reason.
    proc = deploy.run()
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert f"{deploy.clone} points at '{elsewhere}'" in proc.stderr


RACE_SSH_KEYGEN = """#!/bin/sh
# Real ssh-keygen; after the first signature check it moves the tag being checked,
# as a fetch landing between the check and the checkout would.
"$REAL_SSH_KEYGEN" "$@"
rc=$?
case " $* " in
  *" verify "*)
    if [ ! -e "$RACE_ONCE" ]; then
      : > "$RACE_ONCE"
      git -C "$RACE_REPO" update-ref "$RACE_REF" "$RACE_TO"
    fi
    ;;
esac
exit $rc
"""


def test_the_checkout_is_the_verified_commit_even_if_the_tag_moves(deploy, tmp_path) -> None:
    good = commit_marker(deploy.upstream, "# signed")
    sign_tag(deploy.upstream, "deploy/v1.1.0", good, deploy.keys["trusted"])
    attack = commit_marker(deploy.upstream)
    # The clone already holds the attack commit (main is fetched like any branch),
    # so the moved tag can name it. --no-tags: the tag must reach the clone only
    # through the script's quarantine, which is the ref the race moves.
    _git(deploy.clone, "fetch", "-q", "--no-tags", "origin")
    assert not _git(deploy.clone, "tag", "-l", "deploy/v1.1.0")
    race_bin = tmp_path / "racebin"
    race_bin.mkdir()
    _write_exec(race_bin / "ssh-keygen", RACE_SSH_KEYGEN)
    path = os.pathsep.join([str(race_bin), str(tmp_path / "fakebin"), os.environ.get("PATH", "")])
    proc = deploy.run(
        extra_env={
            "PATH": path,
            "REAL_SSH_KEYGEN": shutil.which("ssh-keygen") or "ssh-keygen",
            "RACE_ONCE": str(tmp_path / "race-once"),
            "RACE_REPO": str(deploy.clone),
            "RACE_REF": "refs/deploy-incoming/v1.1.0",
            "RACE_TO": attack,
        }
    )
    assert (tmp_path / "race-once").exists(), "the race never fired"
    # The race really moved the tag: its ref now names the attack commit...
    assert _git(deploy.clone, "rev-parse", "refs/deploy-incoming/v1.1.0") == attack
    # ...and the checkout is still the commit the verified tag object named.
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert deploy.head() == good
    assert not clone_has(deploy.clone, MARKER)


def test_a_release_without_a_deploy_tag_is_named_on_every_run(deploy) -> None:
    unsigned_tag(deploy.upstream, "v5.0.0", deploy.first)
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "WARN: v5.0.0 released, no signed deploy tag; running deploy/v1.0.0" in proc.stderr


@pytest.mark.parametrize("overlong", ["v18446744073709551617.0.0", "v1000000000.0.0"])
def test_an_overlong_release_field_does_not_hide_a_release_without_a_deploy_tag(
    deploy, overlong: str
) -> None:
    unsigned_tag(deploy.upstream, "v5.0.0", deploy.first)
    unsigned_tag(deploy.upstream, overlong, deploy.first)
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "WARN: v5.0.0 released, no signed deploy tag; running deploy/v1.0.0" in proc.stderr
    assert f"{overlong} released" not in proc.stderr


def test_a_nine_digit_release_without_a_deploy_tag_is_named(deploy) -> None:
    unsigned_tag(deploy.upstream, "v999999999.0.0", deploy.first)
    proc = deploy.run()
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert (
        "WARN: v999999999.0.0 released, no signed deploy tag; running deploy/v1.0.0" in proc.stderr
    )


OLD_SSH_KEYGEN = """#!/bin/sh
# An ssh-keygen from before OpenSSH 8.2: no -Y. A stand-in for the tool only.
for arg in "$@"; do
  if [ "$arg" = "-Y" ]; then
    echo "ssh-keygen: illegal option -- Y" >&2
    echo "usage: ssh-keygen [-q] [-b bits] [-C comment] [-f output_keyfile]" >&2
    exit 1
  fi
done
exec "$REAL_SSH_KEYGEN" "$@"
"""

OLD_GIT = """#!/bin/sh
# A git from before 2.34 as far as its version goes. A stand-in for the tool only.
if [ "$1" = "--version" ]; then echo "git version 2.30.1"; exit 0; fi
exec "$REAL_GIT" "$@"
"""


@pytest.mark.parametrize(
    ("tool", "message"),
    [
        ("ssh-keygen", "ssh-keygen does not support -Y find-principals (OpenSSH 8.2 or later"),
        (
            "git",
            "git 2.34 or later is required to verify SSH-signed tags (found: git version 2.30.1)",
        ),
    ],
)
def test_tools_too_old_to_check_a_signature_stop_the_run_with_a_named_reason(
    deploy, tmp_path, tool: str, message: str
) -> None:
    new = commit_marker(deploy.upstream, "# a signed change")
    sign_tag(deploy.upstream, "deploy/v1.1.0", new, deploy.keys["trusted"])
    old_bin = tmp_path / "oldbin"
    old_bin.mkdir()
    _write_exec(old_bin / tool, OLD_SSH_KEYGEN if tool == "ssh-keygen" else OLD_GIT)
    path = os.pathsep.join([str(old_bin), str(tmp_path / "fakebin"), os.environ.get("PATH", "")])
    env = {
        "PATH": path,
        "QPY_NEXT": "nm000001\tv1",
        "REAL_SSH_KEYGEN": shutil.which("ssh-keygen") or "ssh-keygen",
        "REAL_GIT": shutil.which("git") or "git",
    }
    proc = deploy.run(extra_env=env)
    assert proc.returncode == 77, proc.stdout + proc.stderr
    assert message in proc.stderr
    assert deploy.head() == deploy.first
    assert deploy.qpy_calls() == []
    report = deploy.run(args=["--verify-deploy"], extra_env=env)
    assert report.returncode == 77
    assert message in report.stdout


def test_staging_runs_do_not_warn_about_releases(deploy) -> None:
    """deploy-dev/ numbers are the staging deploy count, not release numbers."""
    unsigned_tag(deploy.upstream, "v5.0.0", deploy.first)
    proc = deploy.run(args=["--test"])
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "released, no signed deploy tag" not in proc.stderr


# -- the biosigIO release a failure is recorded under (#2292) --
#
# reconcile retries a failed dataset once the engine or the biosigIO release it
# failed under is no longer current. The driver is what knows the release: setup()
# probes it, and both `qpy reconcile` and `qpy fail` must receive it, or the queue
# compares against nothing and a failure outlives the reader that caused it.


def _flag_value(call: str, flag: str) -> str | None:
    argv = call.split()
    return argv[argv.index(flag) + 1] if flag in argv else None


def test_the_probed_biosigio_reaches_reconcile_and_fail(ack_run) -> None:
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(biosigio_version="1.2.14", extra_env={"QPY_NEXT": TWO_QUEUED, "FAKE_DRIVER_RC": "1"})

    assert proc.returncode == 0, proc.stdout + proc.stderr
    (reconcile,) = _calls_for(qpy_calls, "reconcile")
    assert _flag_value(reconcile, "--biosigio-version") == "1.2.14", reconcile
    fails = _calls_for(qpy_calls, "fail")
    assert len(fails) == 2, qpy_calls()
    assert [_flag_value(c, "--biosigio-version") for c in fails] == ["1.2.14"] * 2, fails


def test_an_unreadable_probe_passes_no_biosigio_version(ack_run) -> None:
    """The probe accepted the release but its last line is not a version (here a
    line the package prints at exit, after the probe's own). A guess would be
    worse than nothing: the queue reads a missing value as "unknown" and never
    retries on it, and reads a wrong one as a reader change."""
    run, qpy_calls, _ack_file, _log = ack_run

    proc = run(
        biosigio_version="1.2.14",
        biosigio_init_extra='import atexit\natexit.register(print, "goodbye from biosigio")\n',
        extra_env={"QPY_NEXT": TWO_QUEUED, "FAKE_DRIVER_RC": "1"},
    )

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "biosigio version unreadable from the probe" in proc.stderr
    (reconcile,) = _calls_for(qpy_calls, "reconcile")
    fails = _calls_for(qpy_calls, "fail")
    assert len(fails) == 2, qpy_calls()
    for call in [reconcile, *fails]:
        assert "--biosigio-version" not in call.split(), call


@pytest.mark.parametrize(
    ("callback", "kind"),
    [
        (_missing(1, errors=2, deterministic=True), "deterministic"),
        (_missing(3), "storage"),
        ({"dataset_id": "nm000276", "status": "failed"}, "generic"),
    ],
)
def test_every_failure_verdict_carries_the_biosigio_version(tmp_path, callback, kind) -> None:
    (call,) = _failure_verdict(tmp_path, callback, probe_output="1.2.14")
    argv = call.split("\t")
    assert argv[:2] == ["fail", "nm000276"], kind
    assert argv[argv.index("--biosigio-version") + 1] == "1.2.14", (kind, argv)
    assert ("--deterministic" in argv) is (kind == "deterministic")


def test_the_probe_version_is_its_last_line(tmp_path) -> None:
    # A warning raised on import arrives first (setup() reads the probe with 2>&1).
    (call,) = _failure_verdict(
        tmp_path,
        {"dataset_id": "nm000276", "status": "failed"},
        probe_output="UserWarning: something on import\n1.2.14.post1",
    )
    argv = call.split("\t")
    assert argv[argv.index("--biosigio-version") + 1] == "1.2.14.post1", argv


def test_a_held_failed_retry_is_re_raised_as_its_own_error_line(ack_run) -> None:
    """The failed-row notice (#2292) gets the same treatment as the engine one:
    an ERROR line of its own naming the preview and the ack file."""
    run, qpy_calls, ack_file, _ = ack_run

    result = run(
        reconcile_out="queued=0 FAILED REQUEUE PENDING ACK: 40 failed or data_failed row(s)"
    )
    assert result.returncode == 0, result.stderr
    assert "--engine-requeue-ack" not in " ".join(qpy_calls())
    assert "failed datasets are waiting to be retried" in result.stderr
    assert "--preview-engine-bump" in result.stderr
    assert str(ack_file) in result.stderr
    assert "an engine bump is waiting" not in result.stderr


def test_both_pending_notices_are_raised_together(ack_run) -> None:
    run, _qpy_calls, _ack_file, _ = ack_run

    result = run(
        reconcile_out="queued=0 ENGINE BUMP PENDING ACK: 312 done FAILED REQUEUE PENDING ACK: 40 failed"
    )
    assert result.returncode == 0, result.stderr
    assert "an engine bump is waiting for acknowledgment" in result.stderr
    assert "failed datasets are waiting to be retried" in result.stderr
    assert result.stderr.count("--preview-engine-bump") == 2


def test_the_preview_judges_failures_against_the_installed_biosigio(ack_run) -> None:
    run, qpy_calls, _ack_file, _ = ack_run

    result = run(args=["--preview-engine-bump"], biosigio_version="1.2.14")
    assert result.returncode == 0, result.stdout + result.stderr
    (preview,) = _calls_for(qpy_calls, "engine-preview")
    assert _flag_value(preview, "--biosigio-version") == "1.2.14", preview
