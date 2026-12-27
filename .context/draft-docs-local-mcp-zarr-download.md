# Draft: docs for the Zarr download and the local MCP server

Draft pages for `nemarOrg/docs` (the local MCP and Zarr download epic, phase 5.2). Each section below is named by the source path of the page it creates or extends there. Nothing here has been published. The decisions behind it are in [ADR 0198](decisions/0198-the-mcp-recording-tools-run-locally-and-a-downloaded-zarr-copy-is-a-versioned-source.md).

`test/zarr-download-docs-example.test.ts` extracts the Python script in the `local-copy.md` section and runs it, so change the script and the test together.

---

## `src/content/docs/cli/commands/zarr.mdx` (new)

### `nemar zarr read`

Reads a time window of one recording of a public dataset. With no downloaded copy it reads from the Zarr host, fetching only the chunks the window needs and caching them on disk.

```bash
nemar zarr read nm000104 sub-01/eeg/sub-01_task-rest_eeg.edf --start 10 --duration 2
nemar zarr read nm000104 sub-01/eeg/sub-01_task-rest_eeg.edf --start 0 --duration 5 --channels 0,1 --out window.bin
nemar zarr read nm000104 sub-01/eeg/sub-01_task-rest_eeg.edf --start 10 --duration 2 --data-root /data/nemar --json
```

#### Reading a downloaded copy

With a data root set (`--data-root`, then `NEMAR_ZARR_DATA_ROOT`, then the saved root), `nemar zarr read` reads a copy made by `nemar zarr download`, by the same rules as `nemar mcp serve`. A data root that is set but wrong (not absolute, missing, not a folder, not readable) stops the command.

| Case | What is read | What the output says |
| --- | --- | --- |
| The live version is downloaded and holds the recording's level 0 | The copy | "Read from the downloaded copy, version ..., data root ..." |
| The live version is downloaded without this recording | The host | The store "isn't downloaded yet in version ..." |
| Only other versions are downloaded | The host | The copy holds a different version; `nemar zarr download <id> --update` |
| Offline, the newest usable version holds the recording | The copy | "Served offline from the downloaded copy ...", and which checks could not be made |
| Offline, the newest usable version does not hold it | Nothing | It is not downloaded in that version. Older versions are not tried |
| Offline, no usable version | Nothing | The network error |
| No copy of the dataset, or no data root | The host | Nothing extra |

Offline means `index.json` gets no answer at all. An error answer (404, 403, 5xx) is not offline, and the copy is not read for it.

One window comes wholly from the copy or wholly from the host. After a read from the copy, the store's flag is checked again before anything is printed or written: if it was cleared (a repair ran), the window is read from the host, or, offline, the command fails and leaves any file at the `--out` path as it was. This is not snapshot consistency, so do not repair a store while it is being read where strict integrity is needed.

The `--out` file is the same whichever source was read. `--json` adds `source` (`kind` is `local` or `remote`; a local one has `version_id`, `data_root`, `data_root_source`, and `offline` when offline) and `notes`. Both are absent when no copy of the dataset is involved. `nemar engine status` shows the data root in use.

### `nemar zarr download`

Downloads the Zarr serving copy of a public NEMAR dataset into your data root, as `<data root>/<id>/zarr/<version>/`. No sign-in is needed. Running the same command again resumes it.

```bash
nemar zarr data-root /data/nemar                       # once per machine
nemar zarr download nm000104                           # the whole dataset
nemar zarr download nm000104 --subjects sub-01,02      # recording filters
nemar zarr download nm000104 sub-01/eeg                # BIDS paths
nemar zarr download s3://nemar/nm000104/zarr/sub-01    # a link to the copy
nemar zarr download nm000104 --level0-only             # no downsampled views
nemar zarr download nm000104 --no-data                 # metadata only
nemar zarr download nm000104 --update --prune          # move to the new version
```

Links are `s3://nemar/<id>/zarr/...`, the `nemar.s3` and `s3.amazonaws.com` `https` spellings of the same object, or `https://zarr.nemar.org/<id>/zarr/...`. A link selects the recordings under it (a store, a subject or session folder, or a chunk inside a store). Several links must name one dataset, and any other host is refused. Name recordings one way: filters, or links, or BIDS paths.

| Option | Meaning |
| --- | --- |
| `--data-root <dir>` | Data root for this run |
| `-o, --output <dir>` | Use this as the dataset folder (`<dir>/zarr/<version>/`) instead of the data root |
| `-j, --jobs <number>` | Parallel downloads (default 4, at most 16) |
| `--subjects`, `--sessions`, `--tasks`, `--runs`, `--datatypes` | Comma-separated recording filters, as in `nemar dataset download` |
| `--level0-only` | Leave out the downsampled views |
| `--no-data` | Only `index.json`, the `zarr.json` files and `events.parquet` |
| `--resume` | Continue the version in progress, with its recorded selection |
| `--update` | Move to the dataset's current version |
| `--prune` | With `--update`: delete older versions the new one covers, after asking |
| `--verify-local` | Re-hash every file on disk against its record |
| `--verify-remote` | Compare every file's ETag with the server's |
| `--no-verify` | Skip the MD5 check for this run (size is still checked) |
| `--require-complete` | Exit 1 when selected recordings are missing |
| `-y, --yes` | Confirm large downloads, `-o` and `--prune` |
| `--json` | Print the report as JSON |

Exit codes: 0 for complete, partial (unless `--require-complete`) and declined; 1 for a failed run, a refusal, or partial with `--require-complete`.

### `nemar zarr unlock`

One download of a dataset runs per data root. A lock is recovered automatically only when its owner can be shown to be dead on the same machine. In every other case (another host, another container, an unreadable owner) the download is refused and you release the lock yourself, after checking that the other run is gone. Breaking the lock of a running download can corrupt it.

```bash
nemar zarr unlock nm000104
nemar zarr unlock -o /scratch/nm000104 --yes           # a download made with -o
```

It prints who holds the lock and asks. With no terminal, pass `--yes`.

### `nemar zarr data-root`

```bash
nemar zarr data-root                    # the root in effect and where it came from
nemar zarr data-root /data/nemar        # save it
```

---

## `src/content/docs/cli/guides/downloading.md`: add "Downloading the Zarr copy"

The Zarr copy is the chunked, ready-to-read form of a dataset's raw recordings. Download it when you will read the same data repeatedly, or need it without a network. It is not the BIDS files.

### The data root

The data root is the folder that holds every downloaded copy. It is taken from, in order:

1. `--data-root <dir>`;
2. the `NEMAR_ZARR_DATA_ROOT` environment variable;
3. the root saved with `nemar zarr data-root <dir>`.

With none set, a download is refused. The flag and the variable apply to one run and do not change the saved root. The exception is an offer: a download given `--data-root` in a terminal, without `--yes`, with no root saved, asks once whether to save it. The saved root belongs to the machine, not to an account.

### `-o`

`-o X` makes X the dataset folder itself: the copy goes to `X/zarr/<version>/`. It cannot be combined with `--data-root`, and it asks first (`--yes` without a terminal). `nemar zarr read` and `nemar mcp serve` only read copies inside the data root, so they see an `-o` copy only if X is named after the dataset and X's parent is the data root.

### Size and space

The size is bounded from the metadata first. A run that fits and is under 50 GB (50,000,000,000 bytes) starts at once. Otherwise the estimate is shown; above 50 GB you are asked, and with no terminal `--yes` is required. A run whose estimate plus 10% does not fit in the free space is refused, and `--yes` does not override that. Files already on disk are not counted.

### Resume, update and prune

A download is of one version of the dataset. The dataset can be converted again in place, so:

- Running the same command again resumes the version in progress.
- When the dataset has a newer version, a plain re-run or `--resume` stops and says so.
- `--update` downloads the new version into its own folder. Recordings whose conversion did not change are checked and then hard-linked from the previous version (copied where links fail). An old version that was incomplete is marked superseded and is never resumed.
- Old versions are kept unless `--update --prune` deletes those the new, complete version covers. It shows the space freed and asks. A process still reading a pruned version will fail.

### What a run keeps

A download never narrows the kept selection. A new selection is added to the recorded one, and a level only widens: a full download beats `--level0-only`, which beats `--no-data`. With no filters, `--update` repeats the recorded selection. An `--update` with filters processes only the recordings it names in that run, so the new version stays `in_progress` until a later run without filters brings over the rest: `--update` or `--resume` repeats the recorded selection, while a plain re-run with no filters asks for the whole dataset. `--resume` continues the recorded selection only.

### Verification

By default each file is checked as it arrives. `--verify-local` re-hashes every file on disk and finds damage that kept the size and time. `--verify-remote` compares every file's ETag with the server's and finds a copy that is intact but out of date. Either one fetches again what fails. A damaged file that other versions share by hard link is repaired in the version being downloaded only, and the others are named in a warning.

Some chunks are never written by the converter. The server answers 403 for them, and the downloader accepts that only under narrow compatibility rules. They read as zeros, and the summary counts them.

### Windows

Where hard links fail, reused files are copied. Paths over 259 characters are refused (names that differ only in case are refused on every system). The read-only attribute belongs to a file, not to a name, so replacing or deleting a file that is linked into another version clears that version's protection too. Windows has been tested with simulated errors only.

---

## `src/content/docs/platform/zarr/local-copy.md` (new)

### Layout

```
<data root>/<id>/
  .nemar/download.lock/          while a download runs
  nemar-derivatives/             reserved, not written yet
  zarr/<version>/
    index.json                   the dataset's index for this version
    events.parquet               when the dataset has one
    <recording path>.zarr/       the stores, laid out as on the server
    .nemar/manifest.json         what was asked for and what is complete
    .nemar/stores/...            per-file records
```

A version id is the index's `updated_utc` without colons, a hyphen, and the first 12 characters of `source_commit`, for example `2026-11-30T065113Z-fa8340e0760e`. Ids sort by time. A version marked `superseded_by` in its manifest was left incomplete when the dataset was converted again.

A downloaded copy is an immutable input. Its data files are read-only and may be shared between versions by hard links. Tools that process it write their output somewhere else.

### The reader rule

In Zarr, a missing chunk is not an error: it reads as the fill value. So the folder alone does not tell you what you have. Read the manifest first.

- For level 0, use a store only when it has `level0_complete: true` and its `state` is not `failed` or `inconsistent`.
- For the downsampled views, use a store only when its `state` is `complete` and the manifest's `selection` has neither `level0_only` nor `metadata_only`.
- `state: "complete"` means every object the download selected is in place. A `--level0-only` copy has `complete` stores without views, and a `--no-data` copy has `complete` stores with no signal at all (they never get `level0_complete`).
- Opening anything else may silently read fill values.

The top-level `status` is `complete` when every selected store is complete and no selected recording is missing from the dataset's index, `partial` when the stores are complete but some selected recordings are listed as failed or pending, and otherwise `in_progress` or `inconsistent`.

### Reading while a download or repair runs

Every file arrives by an atomic rename, so a file is always whole. The downloader clears a store's flag before it repairs the store, so a reader can read the flag again after reading and discard the result if it was cleared. This is not snapshot consistency: a flag cleared and set again while a read runs passes that check. Where strict integrity is needed, do not repair a store (`--verify-local`, `--resume`, `--update`) while it is being read.

### Locks

The downloader holds `<data root>/<id>/.nemar/download.lock` while it writes. Readers take no lock. Anything else that writes into a data root must respect it. See `nemar zarr unlock` for a lock that was left behind.

### Example: reading the copy from Python

This script picks the newest version, lists the stores it may read, reads a window of level 0 from each and writes it as a NumPy file outside the data root. It needs only `zarr` (which brings NumPy) and the standard library. Run it with [uv](https://docs.astral.sh/uv/):

```bash
uv run read_copy.py /data/nemar nm000104 ./windows --start 0 --samples 1000
```

By default it reads stores that are `complete`. Add `--level0` to also read stores whose level 0 is complete and whose views are not.

```python
# /// script
# requires-python = ">=3.11"
# dependencies = ["zarr>=3"]
# ///
"""Read a window of level 0 from every finished store of a downloaded NEMAR Zarr copy."""

import argparse
import json
import re
from pathlib import Path

import numpy as np
import zarr

VERSION_ID = re.compile(r"\d{4}-\d{2}-\d{2}T\d{6}Z-[0-9a-f]{12}")


def read_manifest(version_dir):
    """The version's manifest, or None when there is none this script understands."""
    try:
        manifest = json.loads((version_dir / ".nemar" / "manifest.json").read_text())
    except (OSError, ValueError):
        return None
    if manifest.get("format") != "nemar-zarr-download" or manifest.get("format_version") != 1:
        return None
    return manifest


def newest_version(dataset_dir):
    """Step 1: the newest version that was not superseded."""
    for version_dir in sorted((dataset_dir / "zarr").iterdir(), reverse=True):
        if not VERSION_ID.fullmatch(version_dir.name):
            continue
        manifest = read_manifest(version_dir)
        if manifest is not None and "superseded_by" not in manifest:
            return version_dir, manifest
    raise SystemExit(f"no usable version under {dataset_dir}")


def readable(store, level0_is_enough):
    """Step 2: may level 0 of this store be read?"""
    if not store.get("level0_complete") or store["state"] in ("failed", "inconsistent"):
        return False
    return level0_is_enough or store["state"] == "complete"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_root", type=Path)
    parser.add_argument("dataset_id")
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--start", type=int, default=0, help="first sample")
    parser.add_argument("--samples", type=int, default=1000, help="number of samples")
    parser.add_argument("--level0", action="store_true", help="level 0 alone is enough")
    args = parser.parse_args()
    if args.start < 0 or args.samples < 1:
        parser.error("--start must be 0 or more and --samples 1 or more")

    data_root = args.data_root.resolve()
    output_dir = args.output_dir.resolve()
    if output_dir == data_root or data_root in output_dir.parents:
        raise SystemExit("write the output outside the data root")

    version_dir, manifest = newest_version(data_root / args.dataset_id)
    print(f"version_id     {manifest['version_id']}")
    print(f"status         {manifest['status']}  (complete: every selected store is complete)")
    print(f"source_commit  {manifest['source_commit']}")

    index = json.loads((version_dir / "index.json").read_text())
    groups_of = {s["zarr"]: s.get("groups") or [] for s in index["stores"]}
    output_dir.mkdir(parents=True, exist_ok=True)

    for store in manifest["stores"]:
        name = store["zarr"]
        if name not in groups_of or not groups_of[name]:
            continue
        if not readable(store, args.level0):
            print(f"skipped        {name} (not finished)")
            continue

        # Step 3: open the store read-only and read a window of level 0.
        group = groups_of[name][0]
        root = zarr.open_group(version_dir / name, mode="r")
        level0 = root[group["name"]]["0"]
        digital = level0[:, args.start : args.start + args.samples]
        scale = np.asarray(level0.attrs["scale"], dtype=np.float64)[: digital.shape[0]]
        offset = np.asarray(level0.attrs["offset"], dtype=np.float64)[: digital.shape[0]]
        physical = digital.astype(np.float64) * scale[:, None] + offset[:, None]

        # A repair clears the flag before it replaces a file: check again after reading.
        now = read_manifest(version_dir)
        after = next((s for s in now["stores"] if s["zarr"] == name), None) if now else None
        if after is None or not readable(after, args.level0):
            print(f"discarded      {name} (changed during the read)")
            continue

        # Step 4: write outside the data root. The version folder is never written to.
        target = output_dir / (name.removesuffix(".zarr").replace("/", "__") + ".npy")
        np.save(target, physical)
        print(f"wrote          {name} {group['name']} {physical.shape} {target}")


if __name__ == "__main__":
    main()
```

Groups and channel counts come from the version's `index.json`; the script reads the first group of each recording.

### What a script like this does not get

A Python script, or any tool other than `nemar zarr read` and `nemar mcp serve`, reads the files directly, so none of the protections those two have apply:

- no coverage check: nothing refuses a store that is not complete, and a missing chunk reads silently as the fill value;
- no re-check of the flags after a read, unless the script does it;
- no comparison with the live index, so it does not know that the dataset has a newer version;
- no cache dropping after a repair.

The manifest checks in the example are the reader's own responsibility, and the limit on snapshot consistency above applies to them too.

---

## `src/content/docs/cli/commands/mcp.mdx` (new)

`nemar mcp serve` runs four NEMAR recording tools on your machine, over stdio: `list_recordings`, `read_window`, `get_events` and `render_overview`. It reads public data only and sends no credentials.

### Setup

Claude Code:

```bash
claude mcp add nemar -- nemar mcp serve
```

Codex:

```bash
codex mcp add nemar -- nemar mcp serve
```

A client that takes JSON configuration:

```json
{"mcpServers": {"nemar": {"command": "nemar", "args": ["mcp", "serve"]}}}
```

### `--data-root`

The server reads downloaded copies under the data root: `--data-root`, then `NEMAR_ZARR_DATA_ROOT`, then the saved root. With none set, or no copy of a dataset under it, everything is read remotely. A data root that is set but wrong (not absolute, missing, not a folder, not readable) stops the server at startup. So does a catalog URL it may not use: only `https`, or `http` to exactly `127.0.0.1` or `[::1]`, is accepted, so `localhost` is refused, and so is a URL carrying a user name or password. A `NEMAR_ZARR_BASE` or `NEMAR_ZARR_DATA_PLANE` that cannot be used stops it too.

### Local recipes and the copy line

`read_window` answers with a read recipe by default, or with a small decoded window when asked for a `taste`. When a finished store of the live version is on disk, the answer reads it: the recipe gains a `local` object (the store's path, the version, the data root and where it was set), and its `python_zarr` code opens that path. The other code samples still read over HTTPS. The response adds one line, "Read from the downloaded copy, version ..., data root ...", and its envelope gains `source`.

Otherwise the answer is the remote one. When nothing is downloaded, a recipe suggests `nemar zarr download`. When the store is only partly downloaded, the response says so.

### A copy of another version

If the copy holds only other versions of the dataset, nothing is read from it. The answer is remote and names both versions and the choice: run `nemar zarr download <id> --update` to read locally, or use the remote recipe. Nothing is downloaded or updated on its own.

### After repairing a version

After repairing a version in place (`--verify-local`, `--verify-remote`, or a resume that fetches damaged files again), restart `nemar mcp serve` to be sure it reads the repaired bytes. The server usually notices on its own, but only on a best-effort basis. `--update` writes a new version folder and needs no restart. Do not repair a store while it is being read if you need strict integrity.

### Offline

Offline means the network gives no answer at all. An error answer (404, 403, 5xx) is not offline, and the copy is not used for it. Offline, the newest usable copy is served and every response says which checks could not be made:

| Case | Public status checked? | Live version checked? |
| --- | --- | --- |
| Catalog unreachable | No | No |
| Catalog reachable, index unreachable | Yes | No |

With the catalog unreachable, the DOI, license and verification status are empty, since only the catalog has them. A recording that is not downloaded is an error that names it and the version. A dataset whose events come from its repository's `events.tsv`, not `events.parquet`, has no events offline.

### What still runs on the hosted server

`search_datasets` and `describe_dataset` are not part of the local server. Use the hosted server at `mcp.nemar.org` for them.

---

## `src/content/docs/platform/for-agents.md`: add "Reading recordings on your own machine"

An agent can run NEMAR's recording tools locally with `nemar mcp serve`. The tools and their answers match the hosted server's, windows read again are served from a disk cache, and a downloaded copy (`nemar zarr download <id>`) is read where it covers the request, including with no network. Keep the hosted server configured to search and describe datasets. Setup, the data root and offline behaviour are on the `nemar mcp` command page.
