# ADR 0198: The MCP recording tools run locally, and a downloaded Zarr copy is a versioned source of the shared reader

**Status:** accepted
**Date:** 2026-12-16
**Owner:** Maria Mordyan

## Context

ADR 0120 moved the Zarr read core into `shared/zarr/` and gave the CLI a local engine with a disk cache, but the MCP tools that use that core still run only in the Worker (`backend/src/mcp/`), so every window an agent reads goes over the network.
Two requests followed: a local MCP server, started by the CLI, that answers the hosted recording tools from the local engine and its cache; and a way to download a dataset's whole Zarr serving copy, in addition to streaming it.
Whether the hosted MCP Worker stays beside the local reader or is eventually removed has not been recorded anywhere; this ADR records that it is removed later, in a separate change.
Three facts about the serving copy shape the download:
anonymous `ListObjectsV2` on `s3://nemar` is denied, so object keys must be derived and an absent key answers 403, not 404;
a store is re-converted in place (`sync_store`, `aws s3 sync --delete`) with `index.json` published afterwards, and `merge_index` carries unchanged stores between runs with their own `updated_utc`;
and the copy is large, with a median of about 2 GB per dataset, but on004395 alone is about 1.7 TB in about 2.8 million objects.
Processing must later be able to start before a download finishes, so nothing decided now may assume a downloaded dataset is complete.

## Decision

0. **The local reader is the lasting home of the MCP recording tools.**
   The hosted MCP Worker keeps serving all six tools until a later change removes it; that removal, and what replaces the Worker's `search_datasets` and `describe_dataset` for hosted clients, is its own decision and not part of this one.
1. **The four recording tools become shared code with injected dependencies.**
   `list_recordings`, `read_window`, `get_events` and `render_overview` move out of `backend/src/mcp/` into shared code, which needs a catalog source (`describe(id)`: the public-row gate and the eight catalog fields the tools read), a Fetcher and caches (ADR 0120), a metrics hook and a background-task hook.
   The Worker implements them with D1, `caches.default`, Analytics Engine and `waitUntil`, and keeps its behaviour byte for byte.
   `search_datasets` and `describe_dataset` stay Worker-only in this decision; the catalog source is the interface they will use, and adding a `search` method and two registrations must be enough to bring them over.
2. **`nemar mcp serve` answers those four tools over stdio** from the local engine and its disk cache.
   The catalog source calls the public `GET /datasets/:id` with no credentials and re-applies the public-row filter on the client (active, public, not sandbox unless exemplar); `is_sandbox` and `is_exemplar` are declared in `shared/contract/dataset.ts`.
   `get_events` and `render_overview` read through the same Fetcher and cache, and the NZE0 protocol is unchanged.
   `index.json` stays uncached on disk (ADR 0120 decision 11); a long-running server re-checks it with a conditional GET (`If-None-Match`) when it opens a dataset again.
   With a data root (decision 4), the server also reads downloaded copies. A data root that is set but wrong (not absolute, missing, not a directory, not readable) stops it at startup rather than reading remotely; with none set, or none of a dataset under it, nothing changes.
   A catalog URL the public fetcher's host rule refuses (anything but `https`, or `http` to exactly `127.0.0.1` or `[::1]`, so `localhost` is refused, and any URL carrying credentials) also stops it at startup, with a message naming the setting to correct and never any part of the URL; a value that is not an `http` or `https` URL gets a generic message.
   Offline means a transport failure only, no answer at all, and then the newest usable copy is served and every response says which checks could not be made:

   | Case | Public status checked? | Live version checked? |
   |---|---|---|
   | Catalog unreachable | No | No |
   | Catalog reachable, index unreachable | Yes | No |

   When the catalog is unreachable, the public-row gate is replaced by the copy's own index, and the fields only the catalog has (DOI, licence, verification status) are null.
   A catalog or index answer (404, 403, 5xx) is not offline: it is answered as without a copy, and the copy is not read.
3. **`read_window` keeps recipe and taste, and the recipe follows the data.**
   Taste keeps the hosted caps (ADR 0049) and reads local or remote objects.
   A recipe points at the local store only when every object the window touches is on disk, and names the version it reads; otherwise it is the existing S3 recipe, with a line suggesting `nemar zarr download` for repeated or offline reads.
   A local recipe keeps the existing fields and adds `local` (the store's path, the version, the data root and where it was set), and its `python_zarr` lane reads that path; the other lanes still read over HTTPS.
   A response that reads the copy says so in one line and in the envelope's `source`, which only the local server sends.
   The four recording tools' shared output schemas now include the optional `local` and `source` fields, so the Worker's advertised `tools/list` schema gains them, although the Worker never sets them and its tool results are unchanged.
   With a copy of another version only, the answer is remote and names both versions and the choice (`nemar zarr download <id> --update`, or the remote recipe); with a partly downloaded one it says what is not downloaded yet.
   Offline, a recording that the copy's index lists but the version does not hold is an error naming the recording and the version.
   No window is written to a file by default.
4. **`nemar zarr download <id>` writes into one explicitly configured data root.**
   Revised 2026-12-26: `nemar zarr download` is the only entry point. The `--zarr` flag this decision first put on `nemar dataset download` and `nemar download` is removed (see "Relation to ADR 0128, ADR 0176 and #2216" below).
   Options it shares with the BIDS download keep their meaning: the recording filters, `-j/--jobs`, `--no-data` (metadata only: `index.json`, the `zarr.json` objects, `events.parquet`), `--resume`, `--update`, `--prune`, `--require-complete` and `--no-verify`.
   It takes no `--include`, `--exclude`, `--stimuli`, `--http` or `--skip-port-check`, and refuses OpenNeuro `ds` identifiers: the Zarr copy covers raw recordings of NEMAR datasets only (ADR 0027) and is always fetched over HTTPS.
   `-o` is allowed but warned about: `read_window` and `nemar mcp serve` only use copies inside the data root, so the user confirms the folder or switches to the data root; with no terminal, `--yes` is the confirmation and without it the command refuses. An `-o` folder is laid out as a dataset folder in the data root (`zarr/<version>/`, `nemar-derivatives/`), so pointing the data root at its parent later makes it usable.
   Before fetching, the command sums the bytes this run will fetch, after the filters and minus what is already on disk, and asks for confirmation above 50 GB (with no terminal, `--yes` is the confirmation and without it the command refuses). The free-space check is separate and `--yes` does not override it.
   The root is taken, for every command that reads or writes it, from `--data-root`, then `NEMAR_ZARR_DATA_ROOT`, then a top-level `zarrDataRoot` in `~/.config/nemar/config.json`; with none set the command refuses.
   `zarrDataRoot` sits beside `activeAccount`, not inside an account, because it describes the machine's disk: switching accounts never changes which copies `nemar mcp serve` sees.
   `nemar zarr data-root <dir>` saves it, and `nemar zarr data-root` shows the root in effect, where it came from, and the saved value when they differ.
   The flag and the variable are overrides for one run and never write the config, so a one-off download or a batch job cannot redirect later reads, and the file that holds API keys is written only on request. The one exception is an offer: a download given `--data-root` in a terminal, with no root saved, asks once whether to save it; with no terminal, with `--yes`, or when the value came from the variable it never asks. When a different root is saved, the download warns that `read_window` and `nemar mcp serve` will keep reading the saved one.
   Responses that read a downloaded copy name the data root and its source.
   With no filter it downloads the whole dataset. It narrows by recording with the same optional, comma-separated filters as the BIDS `nemar dataset download`, matched against each store's BIDS path in `index.json`: `--subjects`, `--sessions`, `--tasks`, `--runs` and `--datatypes`; and by level with `--level0-only`, which leaves out `view/*`.
   Recordings can also be named directly: `nemar zarr download` takes S3 links to the Zarr copy (`s3://nemar/<id>/zarr/...`, `https://nemar.s3.us-east-2.amazonaws.com/<id>/zarr/...` and the other spellings AWS gives the same object) or `zarr.nemar.org` URLs, or a dataset id followed by BIDS paths, as `nemar dataset get [files...]` takes paths.
   A URL is a path prefix matched against the stores in the current `index.json`, so a store, a subject or session folder, or a chunk inside a store each select the stores they fall in; several URLs must name one dataset, and any other host is refused, so the CLI never fetches an arbitrary URL.
   The URL only chooses what to download; the run still reads the current index and is versioned, checked and recorded like any other.
   There is no channel filter: a level-0 shard and a view chunk each hold every channel of their group (keys `<group>/0/c/0/<j>` and `<group>/view/<L>/c/0/0/<j>`, chunked over time only), so fewer channels cannot mean fewer objects, and a store re-encoded with fewer channels would no longer be a verifiable copy of the served one.
   Channels are chosen when reading, as `nemar zarr read --channels` and `read_window` already do.
   The data root mirrors the bucket's prefixes: the serving copy lands in `<root>/<id>/zarr/<version>/`, beside a reserved `<root>/<id>/nemar-derivatives/` (decision 9), where the version is the index's `updated_utc` without colons plus the first 12 characters of `source_commit`; inside it, the S3 layout under `data_base`, `index.json`, `events.parquet` and `.nemar/manifest.json`.
   `source_commit` alone is not a version: the same commit is re-converted (ADR 0120 already keys the cache on `updated_utc` as well), and it moves for NEMAR-only metadata commits (ADR 0144).
   The selection a dataset folder keeps only grows: a plain re-run or an `--update` adds what it names (an `--update` with filters processes only those recordings in that run, and the version stays `in_progress` until the rest is brought over), a level only widens, and a recorded part that matches nothing is kept and reported, not dropped.
5. **A file at its final path is available; the manifest records what was asked and why it is trusted.**
   Every object is written under `.nemar/tmp/`, checked, and renamed into place, so a reader never sees a partial object and never needs the manifest to read.
   Where the producer publishes a chunk's digest (decision 8), the check compares the bytes received with it (`md5-producer`). Otherwise it compares the MD5 of the bytes received with the ETag S3 sends with them (`md5-etag`). No per-object digest is published today; the ETag equals the MD5 only while uploads stay single-part with SSE-S3. When the ETag is not a plain MD5 (it has a `-N` suffix, or the encryption changes), only the size from `Content-Length` is checked, and the record says so.
   This proves a file is what S3 held when it was fetched, not that the producer meant to publish it; that needs the producer's own digests (#3020, decision 8).
   The manifest holds `selection` (whole dataset, or the filters, explicit store paths and level choice of decision 4), a per-store summary, and a `status` measured against `selection`, so `--level0-only` that finished is `complete` and an interrupted full download is `in_progress`.
   Per-object records (key, size, digest, the algorithm it was verified with: `md5-producer`, `md5-etag`, `sha256` from a producer's listing, or `size`, and mtime at verification) live in one file per store, `.nemar/stores/<store path>.json`, written after each rename: on004395 alone has about 2.8 million objects, which as one document would be hundreds of megabytes rewritten on every update.
   Resume trusts a file whose size and mtime match its record and re-hashes one with no record or a mismatch.
   Three checks are kept apart. By default each file is checked as it arrives (`--no-verify` skips the hash for that run, size still checked, as in the BIDS download). `--verify-local` re-hashes every file already on disk against its record. `--verify-remote` sends a HEAD for every file and compares the ETag S3 has now with the recorded one, which finds a copy that is intact but out of date.
   Like `--update`, a run with either verify flag fetches again what fails and then finishes as a normal run; both combine with each other and with the filters.
   One downloader runs per dataset per data root: `<root>/<id>/.nemar/download.lock` is a directory created atomically, with an `owner.json` (host, machine and boot id, pid, process start time, command). A second run is refused and told who holds it. A lock is broken automatically only when its owner is provably dead on the same machine (same host and machine id, and the boot has changed, or the pid is gone or now belongs to a process with another start time, in the same PID namespace: the lock records it on Linux, and a pid of another container means nothing here). Anything else (another host, a pid that cannot be told apart, an unreadable owner) is refused, and `nemar zarr unlock` breaks it by hand. Anything else that writes into a data root must respect this lock.
6. **A version folder is readable while incomplete, and a new version reuses unchanged stores.**
   A store whose `updated_utc` is unchanged has its chunk objects hard-linked from the previous version (copied where links are unavailable), and checked before reuse. Where an array's re-fetched `zarr.json` carries chunk digests (#3020), every chunk's digest is compared with the manifest's record, at no extra request. For arrays without them, three chunk objects per store are checked by HEAD, comparing the ETag S3 returns now with the one recorded at download. Any mismatch fetches the whole store again. Three sampled objects catch a store that was rewritten whole, not one with a few changed chunks; the digests are what make the check complete.
   A downloaded serving copy is an immutable input: its files are read-only, and tools that process it write their output elsewhere, because a file shared with another version through a hard link would change that version too. The downloader never writes in place either: a replacement arrives by rename and so gets a new inode. On Windows the read-only attribute belongs to the file, not to the name, so replacing or deleting a file that is hard-linked into another version clears that version's protection too; Windows is tested only by simulation.
   `index.json`, `events.parquet` and every `zarr.json` are always fetched again, because backfills and the ADR 0085 privacy scrub rewrite `zarr.json` in place without changing `updated_utc`.
7. **The reader resolves sources per object.**
   The downloaded copy is a second source of the shared reader beside the public one: for each object key, the local file if present, otherwise the remote fetch.
   Which requests may use which objects is a policy over that layer. In this decision a request is served wholly from the copy when the copy covers it and wholly from the remote and cache path otherwise; local and remote objects of one store may be combined only when that store's `updated_utc` is the same on both sides.
   Which version is read is a sequence and never an automatic update: with no local copy the read is remote; a local folder of the live version is used; with only other versions nothing is read from them, the read is remote, and the user is told the choice (`nemar zarr download <id> --update`, or the remote recipe).
   A version folder is used only if its manifest parses and it is not marked `superseded_by`.
   A live `index.json` whose `updated_utc` cannot make a version id is malformed, not unknown: the copy is not used and the request is answered remotely.
   A local version that differs from the live one may be older or newer; the rule and the wording ("a different version") are the same.
   What is read from a copy is cached in memory only, per version folder, never in the disk or range cache of remote reads.
   The server drops a version's cached reads when it sees that version's manifest change. Dropping the cache is best effort, not a guarantee. A changed manifest usually shows a different inode, size or change time on the next request, but a change can go undetected: an invalidate-then-repair writes two manifests of the same size, the second can reuse the first's inode number, and the change time may not differ when both writes fall within the filesystem's timestamp resolution. On NFS, the client's attribute cache can also hide a change for a while. Restarting `nemar mcp serve` always drops the cache.
   Coverage comes from the manifest's store flags, and a request is covered whole or not at all: level-0 reads need the store's `level0_complete`, views need it `complete` in a selection that includes them (`--level0-only` and `--no-data` leave stores `complete` without views), events need `events.parquet` in the folder, and a `failed` or `inconsistent` store covers nothing.
   A `--no-data` copy never sets `level0_complete`, so its `complete` stores serve no signal.
   Revised 2026-12-26: `nemar zarr read` (the ADR 0120 engine) reads the copy by the same rules as `nemar mcp serve`, with the same code for the data root (plus its own `--data-root`), the version choice, coverage, the re-check and the wording; this replaces the earlier rule that it did not read the copy.
   It asks the catalog nothing, so offline it gives the note of an unreachable catalog: neither the public status nor the live version was checked.
   It reads level 0 only. One window comes wholly from the copy or wholly from the remote path, the copy is used online only for the live version, and offline means no answer to `index.json` at all, when the newest usable version is chosen first and older ones are never tried for a recording it lacks.
   The re-check runs inside the engine before the window is sent, so nothing of a discarded read is printed or written; online the window is then read remotely, and offline the command fails.
   The `window` reply says where its bytes came from (`source`, in the shape of the MCP envelope's, and `notes`); protocol v0 gains only these two optional fields.
   Readers take no lock, so after a local read the store's flag is read again, and if it was cleared the result is discarded.
   This is not snapshot consistency: atomic object writes and the flag check do not give one during a concurrent repair, and a flag cleared and set again while a read runs passes the re-check.
   Each file read is whole, either the old one or the repaired one; where strict integrity is needed, do not repair a store (`--verify-local`, `--resume`, `--update`) while it is being read.
   A file the copy does not hold answers 403, as S3 does for an absent key, so a local read fails as the remote read of the same store would.
8. **Converter behaviour is checked, not assumed.**
   Keys are derived in `shared/contract` from `index.json` and the `zarr.json` metadata from the store root down (the root's `channel_groups`, a group's `view_levels`, an array's shape and chunk grid, and the `events` group, which the root does not list: its arrays `onset`, `duration` and `code` exist only when its `n_events` is a positive integer, and a missing or invalid `n_events` refuses the store); there is no `zarr.json` above a store, and stores are found only through `index.json`.
   The converter side has proposed (nemarOrg/nemar-cli#3020, comment of 2026-12-15) to record the MD5 of every chunk in its array's `zarr.json` and to backfill every dataset, in place of a separate object list. The reader takes them per array: an array whose `zarr.json` carries them is checked against them, and the keys they name are cross-checked against the derived ones; an array without them falls back to the ETag check. A partial backfill therefore needs nothing special, and no extra request is made, because every `zarr.json` is fetched anyway.
   Chunks and `zarr.json` go up in one `aws s3 sync` with no guaranteed order, so a reader in the middle of a re-conversion can see digests that do not match their chunks; a mismatch is treated as an inconsistent store, retried after the next index, never as a verified file.
   A run's outcome follows the BIDS download's rule (ADR 0005, `classifyGetOutcome`): only positive evidence of absence makes a run `partial` (exit 0, reported; non-zero with `--require-complete`), and a transport or permission fault fails it whatever the counts.
   For the Zarr copy, a recording that `index.json` lists under `failures` or `pending` is that evidence; a 403 on an expected key is not, because S3 answers 403 for a key that is absent and for one that is forbidden, so it is handled in order. First `index.json` is re-checked with `If-None-Match`: if it has changed, the dataset was re-converted during the download (`sync --delete` removes keys before the new index is published), the store is marked inconsistent and the user is told to run again for the new version. If the index is unchanged, the key is retried three times with backoff (S3 reads are strongly consistent, so this only covers a transient refusal) and then fails the run. Other errors (5xx, timeouts) keep the existing download retry policy. Once an array carries its chunk digests, a key it does not name is never requested.
   Not every derived chunk key exists. The converter writes with zarr's default `write_empty_chunks=False`, so a chunk or shard that is entirely fill value is never stored, and S3 answers 403 for it. After the index re-check finds the index unchanged, a 403 on a chunk key is accepted as unwritten (recorded as `absent-fill`, size 0, no file, read as the fill value, counted in the run report) in two cases only, both COMPATIBILITY HEURISTICS and not a guarantee: a chunk of an `events/*` array, and any chunk of a channel group whose level-0 array declares a scale of 0 or 1 for every channel and whose first level-0 shard is itself absent. Producer digests take precedence and make the heuristics unnecessary: an array whose `zarr.json` carries them is treated as exhaustive, a key they name is required (a 403 on it fails as above), and the heuristics are never consulted for it. The residual risk is a chunk that was lost and happens to match a heuristic: it would read as the fill value (zeros), so the downloader does not claim that it can never produce silent zeros where an array has no digests. nemarOrg/nemar-cli#3020 (chunk digests in each array's `zarr.json`) is the definitive fix for this ambiguity.
   A chunk whose `Last-Modified` is later than the `Last-Modified` of the `index.json` that describes it was written by a later run, so its store is marked inconsistent and fetched again after the next index; `zarr.json` objects are exempt and always re-checked by ETag.
9. **NEMAR's derivatives have a reserved place, and are downloaded only as they are listed.**
   Pipeline products are stored in immutable folders at `{id}/nemar-derivatives/{folder}/` (ADR 0175), listed with their files' sizes and SHA-256 digests by `derivatives.nemar.org` (ADR 0178); the first signal will be nemar-floor's cleaned EEG as one `.bzx` per recording (ADR 0176).
   A download of them goes into `<root>/<id>/nemar-derivatives/{folder}/` under the same rules as decision 5, verified by `sha256` against the folder's `derivative.json`, and takes only what the host lists, never a file that is readable by address but not stored.
   `derivatives.nemar.org` and `s3://nemar/{id}/nemar-derivatives/` links join the link allowlist of decision 4, and `selection` gains a derivatives part.
   The download itself already exists upstream as `nemar derivatives get` (temporary file, size and SHA-256 checked against the listing, then rename); the data root's download reuses it with `<root>/<id>/nemar-derivatives/` as its destination rather than writing a second downloader.
   It is not built: `derivatives.nemar.org` listed nothing while the rest of this decision was built, so the download of derivatives is deferred and not part of this change (revised 2026-12-26: no flag is named for it here, since the one first named went with decision 4's).
   Building it waits only for a listed derivative to test against; the layout and the manifest fields are fixed now so that it needs no change to them. Reading a `.bzx` through `read_window` or `nemar mcp serve` is not part of this decision.

### Relation to ADR 0128, ADR 0176 and #2216

Added 2026-12-26.

**Reservation.** `nemar dataset download --zarr` is reserved for the usage accepted upstream.
ADR 0128 gives it to nemarOrg/nemar-cli#2216: a BIDS file snapshot with each data file swapped for a `.bzx` package and the rate-dependent sidecar fields rewritten.
ADR 0176 holds it to the same `.bzx` packing rule as nemar-process's writer: "nemar-process's writer and `nemar dataset download --zarr` (#2216) both use the rule".
This ADR does not use the flag.

**What exists here that #2216 may reuse:**

- the per-store download of a dataset's serving copy: ordered, resumable, and verified per object (producer MD5, ETag or size), with per-object records;
- the per-dataset download lock;
- the size bound and estimate before a run;
- the version folder keyed by `updated_utc` and `source_commit`;
- the selection by BIDS path and recording filters;
- the link parser and its host allowlist.

**What this ADR does not decide:** whether or how #2216 builds on any of this, and anything about `.bzx` packing, reading or the sidecar rewrite. Those belong to ADRs 0128, 0131 and 0176 and to nemarOrg/nemar-cli#2216.

## Consequences

- An agent on a laptop or a cluster node gets the hosted recording tools with repeated small reads served from disk, and a cluster node with no internet access can use a downloaded copy.
- Full windows of data that is not downloaded still go from S3 to the agent's own code; the disk cache helps taste, events and overviews, and downloading is the answer for heavy reuse.
- The Worker's recording tools become a client of shared code, so their parity is tested rather than hoped for; changes to them now cost a shared-code review.
- The CLI gains `@modelcontextprotocol/server`, `hyparquet` and `fast-png` as dependencies.
- The CLI now writes large trees: it must handle hard-link and rename failures on every OS, retry `EPERM`, `EACCES` and `EBUSY` on Windows, refuse paths too long for the platform and keys that differ only in case, and check free space before it starts.
- The three thresholds (confirmation above 50 GB, three objects sampled per store without digests, three retries for a 403) are code constants, not options; only `--yes` is exposed.
- Key derivation duplicates the converter's layout rules until every array carries its chunk digests (#3020), so a layout change in the converter must update `shared/contract` in the same change.
- Reading while a download is still running, and serving one request from both sources, need only a policy change over decision 7, not a new layout.
- Derivative download needs no change to the layout or the manifest when it is built, and reuses `nemar derivatives get`; it waits on NEMAR listing a derivative, not on this decision.

## Alternatives considered

- **Keep the tools Worker-only and point a local MCP proxy at them:** every read still crosses the network, which is what the request is about.
- **A `file` mode that writes each window to a `.npy` file:** cached reads for remote data, but a second copy of every window, a temporary-file lifecycle and a local-only mode the parity tests must exclude; it stays possible later as an explicit option.
- **`aws s3 sync --no-sign-request`:** listing is denied.
- **`source_commit` as the version:** wrong for same-commit re-conversions and for metadata-only commits.
- **The `nemar.store-content.v1` digest (ADR 0123) as a store version:** it is computed over one group's decoded values for keying derivatives and is not published per store in `index.json`.
- **Stage a new version and swap it in when complete:** nothing in it is readable until it is whole, which rules out processing during a download.
- **Copy downloads into the 2 GiB disk cache:** one dataset can be larger than the whole cache, and an LRU would evict what the user asked to keep.

## Receipts

- ADR 0175, ADR 0176, ADR 0178 (derivative store, signals, public derivative host); `derivatives.nemar.org` listed no dataset on 2026-12-16.
- ADR 0049 (recipe first, taste caps), ADR 0071 (recipes lead with physical units), ADR 0076 (the AWS-sponsored bucket), ADR 0085 (privacy scrub in place), ADR 0120 (shared read core, engine, cache identity), ADR 0124 (one conformance suite for every reader, proposed; the local source is a reader it will cover), ADR 0144 (index commits ahead of their tag).
- `scripts/zarr/generate_zarr.py`: `merge_index`, `sync_store`, `merge_manifest`, `write_events_parquet`; `scripts/zarr/patch_power_line_frequency.py`.
- Probes of public endpoints, 2026-12-03 and 2026-12-08: anonymous listing denied; single-part ETags equal MD5 on two objects checked; all 860 indexes read (234,339 stores, every one with `updated_utc`; 4 datasets mix two runs, 17 have stores older than their index); per-dataset sizes measured on 10 datasets.
- nemarOrg/nemar-cli#3020 (per-object digests from the producer; the converter side's comment of 2026-12-15 proposes them in each array's `zarr.json`).
