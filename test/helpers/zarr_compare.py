"""Compare two Zarr v3 stores array by array with zarr-python: `zarr_compare.py <a> <b>`.

Prints {"compared": [paths], "mismatches": [paths], "errors": [text]} as one JSON line. A chunk
or shard that is missing reads as the array's fill_value, so a store written without its
all-fill chunks and the same store downloaded without them compare equal.
"""
import json
import sys

import numpy as np
import zarr


def arrays(path):
    group = zarr.open_group(path, mode="r")
    return {name: arr for name, arr in group.members(max_depth=None) if isinstance(arr, zarr.Array)}


a, b = arrays(sys.argv[1]), arrays(sys.argv[2])
out = {"compared": [], "mismatches": [], "errors": []}
if set(a) != set(b):
    out["errors"].append(f"different arrays: {sorted(set(a) ^ set(b))}")
for name in sorted(set(a) & set(b)):
    out["compared"].append(name)
    if a[name].shape != b[name].shape or not np.array_equal(a[name][...], b[name][...]):
        out["mismatches"].append(name)
print(json.dumps(out))
