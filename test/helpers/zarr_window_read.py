"""Read a window of level 0 with zarr-python: `zarr_window_read.py <store_dir> <start> <n>`.

Prints {"values": [[int, ...] per channel]} as one JSON line: the stored int16 values of
`eeg_250hz/0`, for the downloader's gate that a downloaded store reads like the engine does.
"""
import json
import sys

import zarr

store, start, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
array = zarr.open_group(store, mode="r")["eeg_250hz"]["0"]
print(json.dumps({"values": array[:, start : start + n].astype("int64").tolist()}))
