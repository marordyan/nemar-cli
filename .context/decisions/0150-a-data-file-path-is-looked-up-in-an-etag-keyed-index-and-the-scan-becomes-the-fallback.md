# ADR 0150: A data-file path is looked up in an ETag-keyed index, and the manifest scan becomes the fallback

**Status:** accepted
**Date:** 2026-12-02
**Accepted:** 2026-12-03
**Owner:** Seyed Yahya Shirazi
**Approved:** by the owner, as written, on 2026-12-02 (with the index gate and the per-path floor below, also the owner's answers that day).
**Accepted when:** the pull request that completes the decision merges into `dev`: the one that brings the index work into `dev` if the index gate (Consequences) passes, or the per-path answer cache's own pull request if it fails, which then records the gate's reading and that no index is built.
**Refines:** ADR 0072 (its follow-up, "an index ... still read from the manifest the gate trusts"); supersedes nothing.

## Context

A file request on data.nemar.org (`/<id>/<version>/<path>`) runs `fileOrIndexHandler`, which asks `queryManifest` for `ResolvePathQuery(rawPath)`.
That query streams the whole version manifest through the tokenizer to answer one path, because the verdict must be `JSON.parse`'s (ADR 0072).
The edge copy's 60-second trust window removes the S3 read but not the scan, and the per-isolate answer memo removes the scan only for the same path on the same isolate (both from ADR 0072's amendment of 2026-09-28, #1494).
So a client that walks every file, or splits each file into `Range` requests across connections and isolates, pays a full scan nearly every time (#2635, part of epic #2633).

Billed central processing unit (CPU) time on data.nemar.org is carried by its tail.
Over the 24 hours to 2026-12-02 (nemar-api Workers Observability), its invocations averaged 76.87 ms of CPU against a median of 24 ms and a 90th percentile (P90) of 212 ms, so the mean is about 3.2 times the median (computed; the logs were sampled at 100% for part of that window and 20% after, so ratios across it assume a steady traffic mix).
Datasets imported from OpenNeuro (`on` identifiers) averaged 120 ms (median 44, P90 341) and took 35.6% of the CPU for 22.7% of the invocations (computed); NEMAR's own (`nm`) averaged 64.85 ms (median 21, P90 186).
nm000229, which was 52% of the data-file requests in a 5-minute sample of the same day, was 4.7% of the 24 hours' invocations and 1.0% of the CPU (mean 16.52 ms, median 6), so no single client or dataset explains the bill.

How much of a request's CPU the scan is depends on the manifest.
One scan of nm000229's manifest (1,470 entries) costs 1.1 to 1.2 ms of CPU in local workerd; large manifests cost more: 14.0 to 15.5 ms for on003825 (26,527 entries), 55 to 72.5 ms for on006110 (79,510 entries), and 130 to 132.5 ms for the 149,979-entry test manifest.
What an index can remove is the scan of a file request, so its case rests on the tail; that the tail is such scans is a hypothesis these receipts do not prove (Consequences).
The rest of a request's CPU is not this ADR's: finding it is the CPU attribution that follows this ADR in epic #2633.
The owner set #2635's acceptance on 2026-12-02 to match: billed CPU per request at most 50%, and the 99th percentile (P99) at most 30%, of the baseline taken after the per-request log lines were removed (#2640), at comparable traffic, with the median and P90 reported; the roughly 15 ms floor gets its own issue.

The 5-minute sample, a `wrangler tail` posted on #2636 in which nm000229 was 52% of the data-file requests ([findings](https://github.com/nemarOrg/nemar-cli/issues/2636#issuecomment-7362308753)), also measured how requests repeat: 3.93 requests per distinct path, at most 130 on one path, and 73.9% of data-file requests repeat a dataset, version and path requested in the previous 60 seconds (72.3% in the same data center).

Constraints: the visibility gate runs before any manifest data is read (ADR 0066, ADR 0072); manifests are rewritten in place, so nothing may outlive the S3 ETag it was built from (ADR 0072); a request never holds a whole manifest (#1502); the annex delivery rules of ADR 0095 are unchanged; no WebAssembly (ADR 0050); and no new binding, database or bucket, which would be an owner action.

## Decision

**After the gate and the edge copy's ETag, a file request is answered by the first of four layers that can answer it, and the two new layers key every entry by the manifest's S3 ETag.**
The order is: the per-isolate answer memo (unchanged), the path index, the per-path answer cache, and the scan (unchanged).

1. **The gate runs and the version is resolved first (unchanged).**
   `loadPublishedDataset` and `resolveVersion` run on every request; `latest` becomes a version tag before anything is keyed.
   *Note (ADR 0173):* the gate is now `loadPublicGate`, whose public answer is cached until purged, and `latest` on the file path resolves through a 60-second alias (`resolveVersionCached`); this decision is otherwise unchanged.
2. **The ETag is the edge copy's, vouched for as today.**
   `readManifest` reads the copy's ETag and trusts it only inside the 60-second window or after a 304; a 304 restamps the copy whichever layer then answers.
   The lookup key reaches `readManifest` from the query: `ResolvePathQuery` exposes the path it normalized, and `fileOrIndexHandler` passes that value on, so the route never normalizes a second time.
   A null path (an invalid one) or an empty one (the root) skips both new layers.
3. **The memo answers what this isolate already answered (unchanged).**
   An answer from the index or the per-path cache is memoized under `resolve:<rawPath>` like a scan's.
4. **The path index answers a path that is a key.**
   The index lives in the Workers Cache API of each data center (no new binding), under `<origin>/__nemar-internal/manifest-index/v1/<dataset>/<version tag>/<ETag>/header.json` and `.../shard-<n>.json`, every component `encodeURIComponent`-escaped, stored with the edge copy's seven-day lifetime.
   - *Shard shape.* The manifest's entries, in document order, cut into contiguous shards of at most 512 entries or 256 KiB of UTF-8 JSON, whichever comes first.
     Each shard is a JSON array of `[path, entry]` pairs, the entry exactly as the scan built it, stored as a string body, so every put has a known length.
   - *Header.* Stored last: format `v1`, the ETag, the entry count, the manifest header fields the scan returned (`dataset_id`, `version`, `doi`, `concept_doi`, `created`) and the first path of each shard.
     A refused build stores a refusal header instead (`refused` and the reason), which answers nothing and stops further builds for that ETag.
   - *Lookup.* The header, a binary search of the first paths in JavaScript string order, one shard, and a binary search of its pairs by string equality.
     A match is a `file` answer `{ header, entry }` and reaches the same code a scan's `file` answer reaches.
     No match, no header, a refusal header, or a shard that is missing or does not parse falls through to the next layer.
   - *Per-isolate reuse.* The header, positive or refusal, goes in the answer memo under the ETag.
     The last shard an isolate read stays in one slot outside the memo (one parsed shard, keyed by dataset, version tag, ETag and shard number), so a walk through consecutive paths on one isolate reads each shard once.
   - *Admission.* A build is considered only when the request's read was `fresh` or `revalidated`, that is, the edge copy under the vouched ETag answered it, and the scan answered, having found no usable index (no header, or a header whose shard was missing or broken).
     A read from S3 (`rewrite`) never builds, because its edge-copy write is still in flight in `waitUntil`; so the first request in a cold data center never builds, and a later one does.
   - *The 256 KiB floor.* A manifest under 256 KiB is never indexed and gets no per-path entries, because its scan costs little more than a shard read (about 0.6 to 0.7 ms at 256 KiB, computed from the fixture's 0.8 to 0.9 ms for 341,263 bytes in local workerd, against 0.40 ms).
     The scan counts the bytes it reads; an isolate whose scan found a copy under 256 KiB remembers that in the answer memo under the ETag and from then on skips both new layers for it.
     Only a request whose own scan read at least 256 KiB of the copy schedules a build, and the same ETag names the same bytes, so the build knows the size before its first put and holds nothing extra.
   - *Build state.* An admitted request matches `build-state.json` under the same prefix.
     If it is absent and this isolate is not already building that ETag (a per-isolate in-flight set), the request hands to `waitUntil`, after answering: a put of `build-state.json` saying `building` (stored `max-age=60`), then the build.
     The match and the put are not atomic, so two requests in a data center can both build; the bytes are identical and the header is stored last, so either finishing is enough.
     A transient failure (no copy, a copy under another ETag, a failed or stalled put, a malformed copy, the build deadline) rewrites `build-state.json` as `failed` (stored `max-age=600`) and stores no header, so a failing build is retried at most every ten minutes.
     A request that finds the index `broken` (a header whose shard is missing or does not parse) writes `failed` too, so a rebuild waits out the same ten minutes.
     A build stops at a 20-second deadline, inside the 30 seconds `waitUntil` is documented to allow; one the runtime cuts short anyway cannot write `failed`, and its `building` entry expires after 60 seconds.
   - *Build.* The build first awaits the request's own edge-copy put if there is one (a 304's restamp), reads the edge copy again, stops unless the copy's ETag is the vouched one, scans it with the builder alone, stores each shard as it fills (at most two puts in flight, with backpressure on the scan), and stores the header only after the scan returned `ok` and every put succeeded.
     Building after the answer matters because Cloudflare documents that a put with a chunked body "blocks subsequent `.put()` calls until the current one completes", and the edge-copy write is such a put.
     The scanner reports the `files` container's kind to the builder, because an array of at most ten elements has keys `"0"` to `"9"`, which ascend.
     The builder refuses, with a refusal header, on a second `files` member, an array `files`, a key not strictly greater than the one before (UTF-16 code-unit order), an entry that is not a JSON object, an entry larger than a shard (256 KiB), a number `JSON.stringify` would not write back as itself (an infinity, as `1e999` parses, or negative zero), or more than 600 shards.
5. **The per-path answer cache answers a repeated file path the index could not.**
   The 5-minute sample measured 73.9% of data-file requests repeating a path within 60 seconds (a window in which nm000229 was 52% of them), so by the rule fixed in epic #2633's plan before the sample was read (kept at 30% or more) the per-path answer cache is kept, and it ships first, on its own, into `dev`, for manifests of at least 256 KiB only (the owner's answer of 2026-12-02, the index's floor).
   One Cache API entry per file path, under `<origin>/__nemar-internal/manifest-answer/v1/<dataset>/<version tag>/<ETag>/<normalized path>`, escaped the same way, holding only `{ header, entry }` for a `file` answer.
   It is read only when the index did not answer, and written only for a `file` answer the scan produced, by a put handed to `waitUntil` after the answer.
   Before the index ships it is the only layer between the memo and the scan.
6. **The scan answers everything else (unchanged).**
   Directories, absent and invalid paths, the tombstone walk, `metadata.json` and `manifest.json` keep today's scan.

Why both layers: they remove different scans.
The per-path cache removes the scans of repeated requests (73.9% of the 5-minute sample); the index removes the scan of a path's first request, which is where a client walking a large manifest pays.
The epic's production target is billed Workers CPU milliseconds per request over every nemar-api invocation in one UTC day under 15 (about 102 in November, computed from 7.87 billion over 77 million).
data.nemar.org's median, 24 ms, is itself above 15, so cutting the tail cannot reach that target alone: the tail carries much of the mean (76.87 ms), and the median needs the CPU attribution too.
So the index is justified by the tail alone, and is built only if the index gate in Consequences passes.

## Invariants

- **I1.** The gate and version resolution run before the memo, the index or the per-path cache is read, in the same order as before the manifest is read: the layers live inside `readManifest`, which `fileOrIndexHandler` calls only after `loadPublishedDataset` and `resolveVersion`.
- **I2.** Every index, per-path and build-state key holds the dataset, the version tag and the manifest object's S3 ETag, never a content hash, under `__nemar-internal`, which fails the dataset-id check on every public route.
- **I3.** The index and the per-path cache are read only with the ETag `readManifest` has just vouched for (inside the trust window or after a 304), the same point at which the memo is consulted today; a rewritten manifest has a new ETag, so the old entries are unreachable.
- **I4.** A header is stored only after the builder's scan of the copy returned `ok` and every shard was stored; a malformed, truncated or `files`-less manifest gets no header, and a refusal header answers nothing.
- **I5.** The index and the per-path cache answer only `file` answers for a path that is an exact key; every other question, and a path not found in its shard, goes to the scan, so neither ever returns a 404 of its own.
- **I6.** The builder refuses duplicate keys, a second `files` member, an array `files` (reported by the scanner), a non-object entry, and keys not in strictly ascending UTF-16 order; a refused manifest is never indexed and every request scans, with the per-path cache still answering repeats from the scan's own answers.
- **I7.** Lookup compares strings in an array of pairs and never reads a property, so special names are ordinary keys, as `JSON.parse` builds them; `normalizeBidsPath` already refuses a `__proto__`, `constructor` or `prototype` segment, so no lookup key is one.
- **I8.** The build streams the edge copy and holds at most the shard being filled and two in flight (at most 768 KiB of shard JSON, since no entry is larger than a shard), never the manifest; an isolate holds at most one parsed shard in its slot.
- **I9.** Every answer from any layer goes on to the same delivery: an exact-size plain-object HEAD before a 302, chunks only after a definitive 404, fail closed otherwise (ADR 0095); a `git:` entry goes to the broker (ADR 0066).
- **I10.** A layer's answer is the entry and header a scan of the same bytes returns, so status, headers and body are identical, and only `Server-Timing` differs (the `manifest` stage's `desc` and the `index` stage); an entry `JSON.stringify` would change (an infinity, negative zero) refuses the build instead of being stored altered.
- **I11.** A missing, evicted or unparseable shard or header falls through to the per-path cache and the scan, never to a 404, and counts as a failed build, so that ETag is rebuilt after the ten-minute backoff.
- **I12.** The lookup key is the path `ResolvePathQuery` normalized with `normalizeBidsPath`, handed over rather than computed again.
- **I13.** Keys use the resolved, immutable version tag (`toVersionTag` of `resolveVersion`'s answer), never `latest`.
- **I14.** Shards and per-path entries hold manifest entries and header fields only: no presigned URL, no HEAD outcome, nothing that depends on the request or on S3's state (the intermittent signed-HEAD 403s found on #2636 are re-asked on every request).
- **I15.** The dataset, version tag, ETag (quotes included) and path are each `encodeURIComponent`-escaped in every key.
- **I16.** No edge cache holds the visibility gate's answer: the gate reads D1 on every request, and the layers hold manifest data only, so a dataset turned private is refused before any of them is read.
  *Note (ADR 0173, amended 2026-12-25):* `loadPublicGate` now caches public answers in `caches.default` for 7 days and purges them by URL when a dataset leaves public; the layers still hold manifest data only and run strictly behind `loadPublicGate`, so a private flip refuses every request once the gate key is purged.

## Consequences

- **Expected effect, and its limit.**
  A file request the index answers trades its scan for one shard read: 0.40 ms CPU in local workerd with the header memoized, against a scan of 14.0 to 15.5 ms for on003825, 55 to 72.5 ms for on006110 and 130 to 132.5 ms for the 150,000-entry manifest (measured).
  Across the 5-minute sample's 30 most-read datasets, the request-weighted scan is 1.80 to 1.97 ms of CPU under Bun, 2.1 to 3.8 ms in workerd at the measured ratio of 1.18 to 1.91 (computed): what removing the scan would save per data-file request at that window's traffic mix, in which nm000229 was 52% of data-file requests, against a 24-hour data.nemar.org mean of 76.87 ms.
  Over 24 hours nm000229 was 4.7% of the invocations and 1.0% of the CPU, so the day-weighted saving is unknown until the index gate below is read.
  This ADR does not claim #2635's 5 ms median.
- **The tail is a hypothesis, and it gates the index.**
  That the tail carries the CPU is measured (mean about 3.2 times median over 24 hours); that it is file requests scanning large manifests is not.
  The 24-hour figures are by URL prefix and include directory listings, `metadata.json`, `manifest.json` and 404s, and in the 5-minute sample on003825 (218 of 2,314 requests, 9.4%) is the only large manifest with weight, at 14.0 to 15.5 ms a scan, where the P90 is 212 ms.
  Requests that scan several times (a directory listing with its prior-version diff, a 404 with its tombstone walk over up to ten versions) may carry the tail instead, and they stay on the scan (I5).
  The per-path answer cache is not gated; the index is.
- **The index gate (the owner's answer of 2026-12-02).**
  The index is built only if, over the full UTC day of 2026-12-03 on data.nemar.org, the CPU of 302 responses above a 6 ms floor (their CPU sum minus 6 ms times their count) is at least 30% of all data.nemar.org CPU, and 302 medians rise with manifest size; otherwise this ADR is revisited with whichever status class carries the CPU.
  A full day after the sampling switch is used so the traffic mix, and every ratio over it, is one day's own.
  The query: nemar-api Workers Observability, query builder, that UTC day, filter `$workers.event.request.url` starts with `https://data.nemar.org/`, grouped by `$workers.event.response.status`, with the Count, Sum, Avg, Median, P90 and P99 of `$workers.cpuTimeMs`; then status 302 alone, grouped by request URL, top 50 by Sum; then the 302 medians of the five datasets with the largest Sum, set beside the bench's scan time for their manifests.
- **The index gate's reading, and the outcome (2026-12-03).**
  The owner chose the full UTC day of 2026-12-02 instead of 2026-12-03, and the query above was read by the lead in the owner's Cloudflare dashboard at the owner's request (measured).
  That day straddles the sampling switch, so the rationale of a full day after it is not met; the owner chose that day.
  Logs were sampled at 100% until about 23:00 UTC and at a fifth after, so the absolute sums below are sampled counts rather than totals, and the ratio underweights that last hour.
  This cannot plausibly close the 4.1-point margin: even the raw 302 share, without the 6 ms floor, is 29.2% (computed).
  All data.nemar.org CPU was 71,951,497 ms over 929,584 invocations; 302 responses were 393,933 with 21,032,209 ms of CPU (median 12 ms).
  The gate is (21,032,209 - 6 x 393,933) / 71,951,497 = 25.9% (computed), below the 30% threshold, so the gate failed on the CPU condition alone.
  The medians were read on four datasets chosen across manifest sizes, not the five largest by Sum, and with no bench comparison; they appear to rise with manifest size (nm000229 6 ms, nm000254 70 ms, on003825 123 ms, on006110 693 ms), and the medians condition is moot because the CPU condition failed.
  No index is built; the scan stays the fallback for every manifest under 256 KiB and on a per-path cache miss.
  The status classes carrying the CPU are 200 (22,939,197 ms, 31.9%), 206 (17,485,703 ms, 24.3%, median 278 ms) and 503 (9,337,534 ms, 13.0%), computed against the same total.
  Revisiting them is a new decision, not this ADR's: the 206 range answers are #2707, the 503s #2656, the per-request floor #2687, and the per-request CPU target is the epic's post-release gate (#2633).
  The reading postdated #2684's merge (2026-12-03 02:33 UTC), so this ADR is accepted by the pull request that records it rather than by #2684 itself.
  The decision is complete with the per-path answer cache (#2684, released in 0.10.68).
- **What operators see in `Server-Timing`.**
  The `manifest` stage's `desc` gains `"index"` (the index answered) and `"answer"` (the per-path cache answered) beside `"memo"`, `"fresh"`, `"revalidated"` and `"rewrite"`.
  An `index` stage appears whenever a lookup ran, with its duration and a `desc` of an outcome and the Cache API reads it took: `hit` (the index answered), `absent` (the path is not a key, so the scan answered), `none` (no header under this ETag yet), `refused` (a refusal header), or `broken` (a shard that was missing, or a header or shard that did not parse or stalled for 1 second), as in `desc="hit reads=1"`.
  A request that handed a build to `waitUntil` adds `build;desc="scheduled"`.
- **HEAD requests and the directory listing's prior-version comparison use `ResolvePathQuery` too,** so they pass through the same layers: a HEAD for a file can be answered by the index, and the comparison asks for a directory, which the index does not answer (`absent`), so it scans as today; the route change must test both.
- **What a build costs, and when it pays.**
  A build is measured at 1.93 to 2.20 times a scan's CPU under Bun without puts, and 3.1 to 5.9 times in local workerd with its puts.
  The local Cache API costs (each put, the build multiple and the break-even below) are upper bounds: Miniflare implements the cache in JavaScript in the same workerd process, so its storage work is in the CPU measured.
  A build pays for itself after about 4 to 10 later file requests in that data center that would otherwise have scanned (computed per manifest: build CPU over scan CPU minus a shard read), and after up to about 20 at the 256 KiB floor (computed: 1.9 to 4.1 ms of build against 0.2 to 0.3 ms saved per request).
  A build that never pays costs at most one build per data center and ETag in the entries' seven-day lifetime, plus a rebuild after an eviction or failure no more often than the ten-minute backoff; builds start only after a read the edge copy answered, and concurrent requests can race to the same build.
  Manifests under 256 KiB are never built and get no per-path entries: 12 of the 30 sampled manifests, 352 of 2,314 sampled requests (15.2%), computed.
- **A manifest out of order costs one build attempt per data center and ETag:** an extra scan in `waitUntil` and the shards stored before the breaking key, then a refusal header; afterward each isolate reads that header once, memoizes it, and scans as today, with the per-path cache answering repeats.
  None of the 30 manifests the sample reads is out of order.
- **A rewrite becomes visible as it does today:** within the 60-second trust window, the old ETag's entries keep answering; at the next revalidation S3's 200 brings a new ETag, whose keys hold nothing until a build finishes in that data center, so requests scan (and the per-path cache fills) until then.
- **Storage.** Up to about the manifest's size again in Cache API storage per data center (at most 57 MB of shards for the 63 MB test manifest, computed), free and evictable.
- **Each request spends Cache API calls from the documented quota:** an index hit zero to two beyond the edge copy's (header and shard, each skipped when this isolate holds it), a fall-through to the per-path cache one more, an admitted request one match plus, in `waitUntil`, one put of the build state and one per-path put; a build up to 600 shards plus its copy read, header and build state, inside one invocation.
- **Directories, 404s with their tombstone walk, `metadata.json` and `manifest.json` keep their scans** (I5); answering a directory from contiguous shards is possible later and is not decided here.
- **The route change and the staging measurement on epic #2633 carry this order:** a repeat of an indexed path answers `desc="index"`, not `"answer"`, because the index sits in front of the per-path cache.

## Alternatives considered

- **Build in the same pass as the request's scan** (the first design in epic #2633's plan). Lost to the documented rule that a chunked put blocks the puts after it: the edge copy's write on an S3 read or a 304 restamp is such a put and completes only after the scan, so shard puts in the same pass would stall the scan or be held in memory (I8).
  Building after the answer also keeps building out of every answer (I10).
- **Build from any read, including one from S3.** The edge-copy write a `rewrite` read starts is still in flight in `waitUntil`, so the build's re-read races it in a cold data center and the build state then blocks a retry; building only after a `fresh` or `revalidated` read avoids the race and doubles as the admission rule.
- **A counted admission rule** (build after N scan-answered requests). Each count is a Cache API put, measured at 0.8 to 1.05 ms of CPU locally (an upper bound), about what the scan of a mid-size manifest costs; the `rewrite` exclusion, the 256 KiB floor and the break-even of 4 to 10 requests make it unnecessary.
- **The per-path answer cache in front of the index.** On CPU it is about a tie: a per-path read (0.175 to 0.225 ms in local workerd) plus one put per path's first request (0.8 to 1.05 ms over 3.93 requests per path) comes to 0.38 to 0.49 ms per request against the index's one shard read, 0.40 ms (computed, local upper bounds).
  The order rests on its other grounds: behind the index the per-path cache writes nothing for a path the index answers, and the staging measurement can tell index answers from per-path ones.
  Behind the index it stays the relief for refused manifests and for the time before a build.
- **The per-path answer cache alone.** Removes no first request's scan, so it does nothing for a walk of a large manifest, the tail this ADR is about.
- **Shards in the answer memo** (epic #2633's plan). The memo counts two bytes per character, so a 195 KB shard would take about 390 KB of its 4 MiB cap and evict several hundred small answers (computed); one parsed shard per isolate in its own slot gives the walk the same saving (0.40 ms per lookup) without that eviction.
- **Smaller or larger shards.** At 256 entries the 150,000-entry manifest needs 586 shards against the 1,000-call quota for a lookup of 0.048 ms at the median; at 1,024, 218 shards (the 256 KiB cap binds) for 0.111 to 0.116 ms; 512 gives 293 shards and 0.081 to 0.084 ms (all measured under Bun, bench section 2).
- **Hash-sharded shards.** A path's shard by hash needs every entry in memory to build, or shards in several parts and several reads per lookup; contiguous shards need neither, given ascending keys, which all 30 sampled manifests have.
- **A D1 table in a separate database, built by a queue consumer.** Global and eviction-proof, but a new database is an owner action, every request adds a D1 round trip, and storage grows with every indexed version; never `nemar-db`, whose hourly export locks reads.
- **Workers KV or R2.** Charged per read past the included 10 million: about $34 a month for KV ($0.50 per million) and $24 for R2 ($0.36 per million) at November's 77 million requests (computed), where Cache API reads are free.
- **A sidecar index written at publication.** Every in-place manifest writer, in this and other repositories, would have to rewrite it too, and it would still need I3's ETag check, which the lazy build gets from its key.
- **A whole-manifest memo per isolate.** Holds the manifest, breaking I8 for the large manifests that cost the most.
- **Caching the plain-object HEAD per annex key for a short window.** Saves a subrequest, not CPU (signing the HEAD measured at 0.077 to 0.091 ms under Bun), would cache an S3 state found intermittently wrong on #2636, and would amend ADR 0095; not taken here (I14).

## Receipts

"Bench" is `bun run backend/scripts/bench-manifest-index.ts`, run from the worktree root on 2026-12-02 on a shared machine with a load average of 31 to 59.
The full run was `bun run backend/scripts/bench-manifest-index.ts --manifests=.tmp-cfcost/manifests --weights=.tmp-cfcost/weights.txt --workerd --workerd-manifests=nm000229-v1.0.2.json,on004118-v1.0.0.json,nm000254-v1.0.0.json,on003825-v1.0.2.json,on006110-v1.0.0.json`, twice (the second after a lint-only change to one regular expression); a range spans the two runs.
CPU figures are process CPU time (`process.cpuUsage` for Bun; for workerd, the workerd process's CPU time from `ps`, which reads in 10 ms steps, so each figure divides a difference over many operations); earlier wall-time readings on this machine (a workerd-to-Bun ratio of 2.4 to 3.5) were inflated by load and are superseded.

- **Scan under Bun (measured, the Bun column of bench section 5, after sections 1 to 4 have warmed the code):** nm000132 fixture (341,263 bytes, 1,462 entries) 0.463 to 0.470 ms; generated manifest (63,123,023 bytes, 149,979 entries) 84.3 to 89.1 ms.
- **Build over scan under Bun (measured, bench section 1, each build timed after a scan of the same bytes):** 1.93 to 2.20 (generated manifest: build 151 to 185 ms against scan 70.6 to 86.4 ms).
  Section 1's own fixture scans (1.61 to 2.06 ms) run early, after one warm-up, and are not the scan's cost; they serve only the ratio.
- **Shards at 512 entries or 256 KiB (measured, bench section 2):** 293 shards for the generated manifest, largest 194,612 bytes, header 24,442 bytes, header parse 0.008 ms; one lookup of a shard held as a string (parse and search) 0.081 to 0.084 ms at the median, 0.090 to 0.102 ms mean CPU; all 2,000 sampled lookups equal `JSON.parse`'s entry under `Bun.deepEquals` in strict mode; the builder refuses `1e999`, `-0`, keys out of order, a repeated key, two `files` members and a non-object entry, and (added after the two runs, one comparison per entry) an entry over 256 KiB.
  At 128, 256 and 1,024 entries: 1,172, 586 and 218 shards.
- **Real manifests (measured, bench section 3):** the latest-version manifests of the sample's top 30 datasets, 76,461,935 bytes, read anonymously from S3 with User-Agent `nemar-cf-cost-s2 (read-only)` (twice, the same bytes both times) and deleted after measuring; weights matched for 30 of 30 datasets; all 30 accepted by the builder, 100.0% of 2,314 sampled requests (the top 30 datasets' share of the sample's 2,422 data-file requests); request-weighted scan CPU 1.80 to 1.97 ms under Bun; most shards for one manifest 156 (on006110).
- **The floor under Bun (measured, bench section 4):** a 302 on an answer-memo hit through `dataRoutes` (the production D1 schema on bun:sqlite, the S3 stand-in in a child process, no app middleware) 0.95 to 1.21 ms CPU per request, 0.76 to 0.91 ms for `latest`; the same request scanning the fixture 1.53 to 1.65 ms; signing the HEAD alone 0.077 to 0.091 ms; the presign alone 0.251 to 0.274 ms.
- **Under local workerd (measured, bench section 5):** scan CPU fixture 0.8 to 0.9 ms, generated manifest 130 to 132.5, nm000229 1.1 to 1.2, on004118 1.5 to 1.7, nm000254 6.0, on003825 14.0 to 15.5, on006110 55 to 72.5; workerd CPU over Bun CPU for the same bytes 1.18 to 1.91.
  Cache API with a 194,368-byte shard (upper bounds: Miniflare's cache runs in the same process) and a 398-byte per-path entry: put 0.8 to 1.1 ms and 0.8 to 1.05 ms; match and `text()` of the shard 0.20 to 0.35 ms; match, `text()`, parse and search of the shard 0.40 ms; match and `text()` of the per-path entry 0.175 to 0.225 ms.
  Build with real puts: generated manifest 535 to 595 ms (scan 105 to 125), nm000229 6.5 to 6.75 (1.25), on004118 7.5 to 9.75 (1.75), nm000254 31.25 to 35 (6.25 to 7.5), on003825 86.25 to 96.25 (15.0 to 16.25), on006110 250 to 325 (80).
- **Documented limits (Cloudflare, developers.cloudflare.com/workers/platform/limits/, read 2026-12-02):** Workers Paid allows 1,000 Cache API `put()`, `match()` or `delete()` calls per request, which "shares the same quota as subrequests" (10,000 per invocation by default); a chunked `put()` "blocks subsequent `.put()` calls until the current one completes"; `waitUntil()` extends execution up to 30 seconds after the response.
  Cap (computed): 600 shards plus the copy read, header, build state and the request's other calls (rate-limit counter, per-path entry) stays near 610 of 1,000, and covers 307,200 entries at 512 per shard, three times nm000281's 102,532.
- **The production sample (measured by a 297-second `wrangler tail` of nemar-api on 2026-12-02, [findings on #2636](https://github.com/nemarOrg/nemar-cli/issues/2636#issuecomment-7362308753)):** 73.9% of 2,422 data-file requests repeat a path within 60 seconds (72.3% in the same data center), 3.93 requests per path, 3.5% follow a 503 on the same path, 46% of data requests from autonomous system number (ASN) 45102 (Alibaba Cloud, 44 client addresses), 98.3% of them for nm000229, at a mean of 17.3 ms CPU.
- **nemar-api Workers Observability, 2026-12-02, 24 h (measured; query builder, invocation events by `$workers.event.request.url` prefix, `$workers.cpuTimeMs`; logs sampled at 100% until about 15:00 PST and 20% after, so averages, medians and P90 stand and shares are ratios of sums):** `https://data.nemar.org/` 949,550 invocations, mean 76.87 ms, median 24, P90 212, sum 72,989,796 ms; `https://data.nemar.org/nm00` 725,063, mean 64.85, median 21, P90 186, sum 47,018,787 (64.4% of the CPU, computed); `https://data.nemar.org/on00` 215,666, mean 120, median 44, P90 341, sum 25,952,773 (35.6%, computed); `https://data.nemar.org/nm000229/` 44,551, mean 16.52, median 6, P90 46, sum 736,092 (1.0%, computed).
- **Production, 2026-12-02 (measured):** a `curl -sI` of a production nm000254 file URL read `Server-Timing: gate;dur=34.0, manifest;dur=20.0;desc="fresh"`; the Cloudflare dashboard's Metrics page for the whole nemar-api Worker (Workers & Pages, nemar-api, Metrics, last 24 hours, every request, not data-file 302s alone) read a CPU time median of 23 to 28 ms, P90 164 ms and P99 578 ms; November's billable usage read 7.87 billion CPU milliseconds, about 102 per request (computed), and about 77 million requests is computed from its $20.10 request line at $0.30 per million past the included 10 million.
- Issue #2635, epic #2633; ADR 0066, ADR 0072 and its 2026-09-28 amendment (#1494), ADR 0095, ADR 0050; `backend/src/services/manifest-scan.ts`, `manifest-queries.ts`, `manifest-source.ts`, `manifest-answer-memo.ts`, `backend/src/routes/data.ts`.

## Amendment 2026-12-25: the path index is built (#1509)

The contiguous-shard path index decided above is now built and wired ahead of the per-path answer cache (`backend/src/services/manifest-path-index.ts`, #1509).
The 2026-12-03 gate measured only 302 responses above 6 ms (25.9% against the 30% threshold), while 200 responses carried 22,939,197 ms (31.9% of `data.nemar.org` CPU), and git-tracked file GETs answer 200 through the same `ResolvePathQuery` scan that annexed 302s run.
By 2026-12-25 (release 0.10.81), a client walking 25,000 distinct files of `nm000281` (such as `nemar-py/0.4.0`) missed both the per-isolate memo and the per-path answer cache on every new path and paid a full manifest scan each time: roughly 1,000 ms of production CPU per scan, or about 25,000 s (25 million CPU ms, roughly $0.50 at $0.02 per million CPU ms) per walk (computed).
The 2026-12-25 brief cited `nm000281` at 58 MB (about 138,000 entries at ~420 bytes per entry, about 270 to 280 shards, computed), while the repository records `nm000281` `v1.0.3` at 42,849,468 bytes (102,532 entries, ~418 bytes per entry, measured in ADR 0072); both sit well inside the 63,123,023-byte, 149,979-entry benchmark manifest (293 shards, measured) and the 600-shard cap.

Three clarifications record how the built index fits the current platform:

- **Gate and `latest` alias (ADR 0173).**
  Since 2026-12-14, `loadPublicGate` caches public answers in `caches.default` for 7 days and purges them by URL when a dataset leaves public, and `resolveVersionCached` caches `latest` for 60 seconds, replacing I1's `loadPublishedDataset` and `resolveVersion` and I16's per-request D1 read.
  The index and per-path layers hold manifest data only and run strictly behind `loadPublicGate`, so a private flip refuses every request before touching any manifest or index key once the gate key is purged.
- **Separate `building` lease and terminal `build-state.json` (`built` and `failed`).**
  The in-progress `building` lease (`max-age=60`) is stored under its own key (`build-lease.json`), separate from terminal state (`build-state.json`, `max-age=600`), which holds `failed` or `built` (written after storing a positive or refusal `header.json`).
  Admission reads `build-state.json` first and checks `build-lease.json` only when no terminal state is active, so a late `building` write cannot overwrite `failed` or `built`.
  If a shard is evicted right after a build, the 10-minute `built` cooldown prevents rebuild thrashing while allowing a `broken` read to heal the index cleanly once the cooldown expires.
- **Emergency kill switch without a deploy.**
  Setting the Worker secret `MANIFEST_PATH_INDEX_DISABLED` to `"1"` disables index lookups and background builds without a code deploy; unset or any other value keeps the index on.
  A `wrangler secret put` publishes a new Worker version, so no isolate with an old per-isolate memo keeps serving after the flip, and every memo entry is keyed by a vouched ETag.
  It is never set in `[vars]` or `[env.dev.vars]` of `backend/wrangler-sccn.toml`.

Measured receipts on 2026-12-25 from `bun run backend/scripts/bench-manifest-index.ts --workerd` against the production `manifest-path-index.ts` module:

- **Bun scan and build (section 1 and section 2, 63,123,023 bytes, 149,979 entries, measured):** scan 83.075 ms, build without puts 158.420 ms, build/scan 2.03; at 512 entries / 256 KiB, 293 shards, largest shard 194,611 bytes, header 24,442 bytes, header parse 0.008 ms, lookup p50 0.086 ms, lookup mean CPU 0.100 ms.
- **Local `workerd` (section 5, Miniflare, measured):** 63.1 MB scan 122.500 ms workerd CPU (1.63x Bun's 75.211 ms); 512-entry shard `match`, `text()`, `parseStoredShard` and `lookupInPairs` 0.400 ms workerd CPU (0.448 ms wall); `buildManifestPathIndex` with real puts 600.000 ms workerd CPU against 130.000 ms scan (4.62x, upper bound because Miniflare runs its cache in-process).
- **End-to-end `dataRoutes` 200-file walk (section 6, 100 git-tracked 200s and 100 annexed 302s over the 63,122,135-byte manifest under Bun, measured):** before (`MANIFEST_PATH_INDEX_DISABLED="1"`) 18,667.909 ms total CPU (93.340 ms/req, `manifest desc {"fresh":200}`); after (kill switch off) 1,163.336 ms total CPU (5.817 ms/req, `manifest desc {"index":200}`, plus 326.935 ms for the one build-trigger request), a 93.77% walk CPU reduction.
- **Projected 25,000-file walk on `nm000281` in production (computed):** roughly 5 to 108 s manifest CPU (a 99.6% to 99.98% reduction, about 24.9 million CPU ms saved per walk), breaking even after 4 to 10 requests.
