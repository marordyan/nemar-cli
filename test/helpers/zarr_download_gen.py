"""Writes real Zarr v3 stores shaped like the converter's, for the downloader's tests.

Usage: python -I zarr_download_gen.py '<json spec>'

spec = {"out": dir, "stores": [{"zarr": "sub-01/eeg/sub-01_task-x_eeg.zarr", "channels": 4,
        "samples": 9000, "chunk_samples": 500, "shard_samples": 3000, "kind": "noise",
        "seed": 1, "views": [1, 2]}]}

kind: "noise" (full-range random int16, incompressible), "flat" (zeros), "mixed" (the first
half of the timeline flat, then alternating flat and noisy stretches), "stretches"
(`noisy_shards` noisy shards then `flat_shards` flat ones, repeating).
Each store gets one group `eeg_250hz` with level 0 at `eeg_250hz/0` (sharded, bytes + blosc
inside sharding_indexed with a bytes + crc32c index) and `eeg_250hz/view/<L>` arrays.
"""
import json
import sys

import numpy as np
import zarr
from zarr.codecs import BloscCodec
from zarr.storage import LocalStore

# Write every shard, also an all-zero one: the downloader derives every key, so a missing
# object would be a 403 on a key the index promises.
zarr.config.set({"array.write_empty_chunks": True})

BLOSC = BloscCodec(cname="zstd", clevel=5, shuffle="shuffle")


def signal(kind, channels, samples, rng, shard, spec=None):
    if kind == "flat":
        return np.zeros((channels, samples), dtype=np.int16)
    noise = rng.integers(-32768, 32767, size=(channels, samples), dtype=np.int16)
    if kind == "noise":
        return noise
    if kind == "stretches":
        # Noisy stretches and flat stretches of whole shards, repeating: a long recording with
        # artefacts. `noisy_shards` noisy, then `flat_shards` flat.
        noisy, flat = spec["noisy_shards"], spec["flat_shards"]
        out = np.zeros((channels, samples), dtype=np.int16)
        for i, start in enumerate(range(0, samples, shard)):
            if i % (noisy + flat) < noisy:
                out[:, start:start + shard] = noise[:, start:start + shard]
        return out
    out = np.zeros((channels, samples), dtype=np.int16)
    for i, start in enumerate(range(0, samples, shard)):
        if i >= (samples // shard) // 2 and i % 2 == 0:
            out[:, start:start + shard] = noise[:, start:start + shard]
    return out


def write_store(out, spec):
    root = zarr.open_group(
        LocalStore(f"{out}/{spec['zarr']}"), mode="w", zarr_format=3,
        attributes={"channel_groups": ["eeg_250hz"]},
    )
    views = spec.get("views", [1, 2])
    group = root.create_group("eeg_250hz", attributes={"view_levels": views})
    channels, samples = spec["channels"], spec["samples"]
    chunk, shard = spec["chunk_samples"], spec["shard_samples"]
    rng = np.random.default_rng(spec.get("seed", 0))
    level0 = group.create_array(
        "0", shape=(channels, samples), shards=(channels, shard), chunks=(channels, chunk),
        dtype="int16", compressors=[BLOSC], fill_value=0,
        attributes={"level": 0, "chunk_samples": chunk, "shard_samples": shard},
    )
    level0[:] = signal(spec.get("kind", "noise"), channels, samples, rng, shard, spec)
    if spec.get("plain_array"):
        # Not part of the converter's layout: an unsharded bytes + blosc array, for the size bound.
        plain = group.create_array(
            "plain", shape=(channels, samples), chunks=(channels, chunk), dtype="int16",
            compressors=[BLOSC], fill_value=0,
        )
        plain[:] = signal(spec.get("kind", "noise"), channels, samples, rng, shard, spec)
    view = group.create_group("view")
    for level in views:
        cols = max(1, samples // (4 ** level))
        arr = view.create_array(
            str(level), shape=(channels, cols, 2), shards=(channels, cols, 2),
            chunks=(channels, cols, 2), dtype="int16",
            compressors=[BLOSC], fill_value=0, attributes={"level": level},
        )
        arr[:] = rng.integers(-32768, 32767, size=(channels, cols, 2), dtype=np.int16)


if __name__ == "__main__":
    spec = json.loads(sys.argv[1])
    for store in spec["stores"]:
        write_store(spec["out"], store)
