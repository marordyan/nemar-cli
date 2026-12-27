# Products for the runner-fact contract

- `nemar-floor/` is a real nemar-floor `1.0.0-b5` product.
  It was produced locally by nemarOrg/nemar-process at tag `v0.1.10` (commit 8df99f0e8905f55a9aec446a50a761fd17616139, the first release with `RECIPE_VERSION = "1.0.0-b5"`), with `nemar-recipe run nemar-floor` on that repository's `tests/fixtures/eeg/dataset`.
  The arguments were: dataset `on007823` version `v1.0.0`, the tests' stand-in image digest `sha256:bbbb...` (64 `b`), run id `run-d6-fixture`, and the CPU environment (`uv sync --group runtime --extra cpu`).
  It was checked for host facts by card NP2's rules (no address literal, no user path, no host or user member, no local host or user name) before it was committed.
- `nemar-ica/` is nemarOrg/nemar-process `tests/fixtures/ica-views/product/` byte for byte, at commit 48353d6a377882c7fd48cccbf2820df12a873c2b (the files last changed in 8f542b966c970d10da572607b1a29b87a3c4f2fe).
  It is nemar-ica `1.0.0-b5`: its records hold the runner facts, and it has no runner file.
- `nemar-ica-b6/` is the same fixture regenerated at nemar-ica `1.0.0-b6` (card B6), byte for byte, at nemarOrg/nemar-process commit d22ff689efafaf6365875a2d87ec63fc5ff87ca8 on branch `feature/recipes-b6`: every runner fact of the job is in its runner file `desc-nemarica_runner.json` (card NP2), and no other file holds one.
- `nemar-floor-b7/` is a real nemar-floor `1.0.0-b7` product of the Zarr input, without its two signal files (`.bzx`, 0.4 MB each, which the check does not read).
  It was produced locally by nemarOrg/nemar-process at tag `v0.1.16` (commit 6e3900e4d1c43e45ae144e6b908e9c753533682a) with the arguments a dispatched Zarr job has: `nemar-recipe run nemar-floor --input zarr` on dataset `nm000121` version `v1.0.4`, from the public serving copy, limited by `--recording` to two recordings of subject 1 (runs 4 and 8), with the image digest of the 0.1.16 CPU image and the CPU environment (`uv sync --group runtime --extra cpu`).
  Every runner fact is in its runner file `desc-nemarfloor_runner.json`; it holds no user path, host name or address literal.
  It proves that the recipe separates its runner facts; the version itself is not listed in the contract (ADR 0175, amendment of 2026-12-26).
  Its source is Vangelis P. Oikonomou, Georgios Liaros, Kostantinos Georgiadis, Elisavet Chatzilari, Katerina Adam, Spiros Nikolopoulos, Ioannis Kompatsiaris (2026), Oikonomou2016, SSVEP MAMEM 3 dataset (v1.0.4), NEMAR, https://doi.org/10.82901/nemar.nm000121, under ODC-By-1.0.

`test/contract-derivative-public-view.unit.test.ts` reads them.
