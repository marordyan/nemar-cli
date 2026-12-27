"""Writes unsharded `bytes` + `zstd` arrays of incompressible random data, the worst case for a
stored-size bound: `zarr_zstd_gen.py <out dir>`. One array per (dtype, element count) pair, each
a single chunk, plus a multi-chunk array whose last chunk is an edge chunk (stored padded)."""
import sys

import numpy as np
import zarr
from zarr.codecs import ZstdCodec
from zarr.storage import LocalStore

zarr.config.set({"array.write_empty_chunks": True})
rng = np.random.default_rng(3)
root = zarr.open_group(LocalStore(sys.argv[1]), mode="w", zarr_format=3)
SIZES = [1, 2, 3, 7, 16, 100, 255, 256, 1000, 4096, 20000, 131071, 131072, 300000]
for dtype in ("float64", "int32", "int8"):
    for n in SIZES:
        arr = root.create_array(f"{dtype}_{n}", shape=(n,), chunks=(n,), dtype=dtype,
                                compressors=[ZstdCodec(level=3)], fill_value=0)
        raw = rng.integers(0, 256, size=n * np.dtype(dtype).itemsize, dtype=np.uint8)
        arr[:] = raw.view(dtype)
for level in (1, 22):
    arr = root.create_array(f"edge_l{level}", shape=(1000,), chunks=(300,), dtype="int32",
                            compressors=[ZstdCodec(level=level)], fill_value=0)
    arr[:] = rng.integers(-2**31, 2**31 - 1, size=1000, dtype=np.int32)
