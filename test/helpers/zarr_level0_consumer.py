"""A reader of a Zarr download that is still running, for the downloader's tests.

  consumer.py wait <version_dir> <stop_file> <ready_file>   one JSON line on stdout
      Polls <version_dir>/.nemar/manifest.json. Opens a store only once its
      `level0_complete` is true, sums level 0 (`eeg_250hz/0`) per channel, and
      records the store's `state` and whether the download was still running at
      that moment. Creates <ready_file> once started (imports done). Runs until <stop_file> exists and every store is processed.

  consumer.py open <store_dir>
      Opens one store directly, with no flag, and sums level 0 per channel
      (the hazard: a missing shard of a Zarr v3 array reads as fill_value).
"""

import json
import os
import sys
import time

import numpy as np
import zarr


def level0_sums(store_dir):
    group = zarr.open_group(store_dir, mode="r")
    array = group["eeg_250hz"]["0"]
    return array[:].astype(np.int64).sum(axis=1).tolist()


def wait(version_dir, stop_file, ready_file):
    open(ready_file, "w").close()
    manifest_path = os.path.join(version_dir, ".nemar", "manifest.json")
    done = {}
    parse_errors = 0
    while True:
        stopped = os.path.exists(stop_file)
        if os.path.exists(manifest_path):
            try:
                with open(manifest_path) as f:
                    manifest = json.load(f)
            except ValueError:
                parse_errors += 1  # a manifest is replaced atomically: never half-written
                manifest = {"stores": []}
            for store in manifest["stores"]:
                zarr_path = store["zarr"]
                if zarr_path in done or not store.get("level0_complete"):
                    continue
                running = not os.path.exists(stop_file)
                sums = level0_sums(os.path.join(version_dir, zarr_path))
                done[zarr_path] = {
                    "sums": sums,
                    "state_at_open": store["state"],
                    "download_running": running,
                }
            if stopped and manifest["stores"] and len(done) == len(manifest["stores"]):
                break
        elif stopped:
            break
        time.sleep(0.002)
    print(json.dumps({"stores": done, "parse_errors": parse_errors}))


if __name__ == "__main__":
    if sys.argv[1] == "wait":
        wait(sys.argv[2], sys.argv[3], sys.argv[4])
    else:
        print(json.dumps({"sums": level0_sums(sys.argv[2])}))
