"""Writes real Zarr v3 stores shaped like the converter's, for the downloader's tests.

Usage: python -I zarr_download_gen.py '<json spec>'

spec = {"out": dir, "stores": [{"zarr": "sub-01/eeg/sub-01_task-x_eeg.zarr", "channels": 4,
        "samples": 9000, "chunk_samples": 500, "shard_samples": 3000, "kind": "noise",
        "seed": 1, "views": [1, 2]}]}

kind: "noise" (full-range random int16, incompressible), "smooth" (a random walk of small
steps: compressible, so blosc really compresses it, which a reader that does not decode a
stored-uncompressed frame needs), "flat" (zeros), "mixed" (the first
half of the timeline flat, then alternating flat and noisy stretches), "stretches"
(`noisy_shards` noisy shards then `flat_shards` flat ones, repeating).
Optional keys of a store spec:
  n_events          events in the `events` group (default 20; 0: the group only, no arrays;
                    "missing" or "invalid": a group whose n_events is absent or not an integer)
  zero_duration     the `events/duration` array is all zeros and written the way the converter
                    writes (write_empty_chunks=False), so its one chunk is NOT stored
  scale             "varying" (default), "ones" or "zeros": the level-0 array's per-channel scale
  group             the channel group's name (default `eeg_250hz`)
  constant_group    level 0 and every view are all zeros and written without empty chunks: no
                    shard and no view chunk is stored (a group of constant channels)
Each store gets an `events` group (onset, duration, code: bytes + zstd, one chunk) and one group `eeg_250hz` with level 0 at `eeg_250hz/0` (sharded, bytes + blosc
inside sharding_indexed with a bytes + crc32c index) and `eeg_250hz/view/<L>` arrays.
"""
import json
import sys

import numpy as np
import zarr
from zarr.codecs import BloscCodec, ZstdCodec
from zarr.storage import LocalStore

# Write every shard, also an all-zero one: the downloader derives every key, so a missing
# object would be a 403 on a key the index promises.
zarr.config.set({"array.write_empty_chunks": True})

BLOSC = BloscCodec(cname="zstd", clevel=5, shuffle="shuffle")


def signal(kind, channels, samples, rng, shard, spec=None):
    if kind == "flat":
        return np.zeros((channels, samples), dtype=np.int16)
    if kind == "smooth":
        steps = rng.integers(-3, 4, size=(channels, samples))
        return np.cumsum(steps, axis=1).astype(np.int16)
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


def write_events(root, spec, rng):
    n = spec.get("n_events", 20)
    attrs = {"label_map": {}}
    if n == "missing":
        pass
    elif n == "invalid":
        attrs["n_events"] = "twenty"
    else:
        attrs["n_events"] = n
    events = root.create_group("events", attributes=attrs)
    if not isinstance(n, int) or n == 0:
        return
    onset = np.sort(rng.random(n) * 100.0)
    duration = np.zeros(n) if spec.get("zero_duration") else rng.random(n) + 0.5
    code = rng.integers(1, 9, size=n, dtype=np.int32)
    for name, dtype, data in (("onset", "float64", onset), ("duration", "float64", duration),
                              ("code", "int32", code)):
        # The array reads write_empty_chunks when it is created, not when it is written.
        skip_empty = name == "duration" and spec.get("zero_duration")
        with zarr.config.set({"array.write_empty_chunks": not skip_empty}):
            arr = events.create_array(name, shape=(n,), chunks=(n,), dtype=dtype,
                                      compressors=[ZstdCodec(level=3)], fill_value=0)
            arr[:] = data


def write_store(out, spec):
    root = zarr.open_group(
        LocalStore(f"{out}/{spec['zarr']}"), mode="w", zarr_format=3,
        attributes={"channel_groups": [spec.get("group", "eeg_250hz")]},
    )
    views = spec.get("views", [1, 2])
    group = root.create_group(spec.get("group", "eeg_250hz"), attributes={"view_levels": views})
    channels, samples = spec["channels"], spec["samples"]
    chunk, shard = spec["chunk_samples"], spec["shard_samples"]
    rng = np.random.default_rng(spec.get("seed", 0))
    constant = spec.get("constant_group", False)
    scale = {"ones": [1.0] * channels, "zeros": [0.0] * channels}.get(
        spec.get("scale", "ones" if constant else "varying"), [0.25 + 0.01 * c for c in range(channels)]
    )
    # A constant group is written the way the converter writes one: nothing equal to the fill
    # value is stored. Everything else keeps write_empty_chunks=True (set above). The array
    # reads the setting when it is created, so creation is inside the context too.
    with zarr.config.set({"array.write_empty_chunks": not constant}):
        level0 = group.create_array(
            "0", shape=(channels, samples), shards=(channels, shard), chunks=(channels, chunk),
            dtype="int16", compressors=[BLOSC], fill_value=0,
            attributes={"level": 0, "chunk_samples": chunk, "shard_samples": shard,
                        "scale": scale, "offset": [0.0] * channels},
        )
        level0[:] = (np.zeros((channels, samples), dtype=np.int16) if constant
                     else signal(spec.get("kind", "noise"), channels, samples, rng, shard, spec))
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
        with zarr.config.set({"array.write_empty_chunks": not constant}):
            arr = view.create_array(
                str(level), shape=(channels, cols, 2), shards=(channels, cols, 2),
                chunks=(channels, cols, 2), dtype="int16",
                compressors=[BLOSC], fill_value=0, attributes={"level": level},
            )
            arr[:] = (np.zeros((channels, cols, 2), dtype=np.int16) if constant
                      else rng.integers(-32768, 32767, size=(channels, cols, 2), dtype=np.int16))
    write_events(root, spec, rng)


if __name__ == "__main__":
    spec = json.loads(sys.argv[1])
    for store in spec["stores"]:
        write_store(spec["out"], store)
