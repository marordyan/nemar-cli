# ADR 0178: The public derivative host is the Zarr host's twin, and lists only stored derivatives

**Status:** accepted
**Date:** 2026-12-10
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi

Plan derivative-store-direct, card D5.
This Architecture Decision Record (ADR) decides the public host of the direct derivative store that [ADR 0175](0175-a-pipeline-product-is-uploaded-once-into-a-public-store-beside-its-datasets-zarr-copy.md) puts in the public Amazon Simple Storage Service (S3) bucket `nemar` (staging `nemar-dev`), at `{dataset}/nemar-derivatives/{folder}/`.
ADR 0175 decision 7 names this ADR; it builds on [ADR 0137](0137-quality-views-are-declared-data-drawn-in-the-browser-and-no-figure-image-is-stored.md) decision 7 (the quality route, which still decides what the quality pages read), [ADR 0145](0145-the-public-by-default-bucket-policy-compacts-its-private-carve-outs.md) (the bucket policy and its carve-outs), [ADR 0174](0174-in-production-a-stored-derivative-is-kept.md) (the retention classes as labels) and [ADR 0176](0176-a-derivative-signal-is-one-packed-biosig-zarr-file-per-recording-and-the-floors-cleaned-eeg-is-the-only-one.md) decision 9 (how a signal is served).
It supersedes nothing.

## Context

A stored direct derivative is already public in S3, by the bucket policy, for anyone who has its address.
What it lacks is discovery (nothing lists the folders), browser access (the bucket answers no cross-origin read for NEMAR's pages) and a cache in front of the browser's reads.
`zarr.nemar.org` solved the same problem for the Zarr serving copy: a plain read is redirected to S3, so no large file passes through Cloudflare, and a browser read from a NEMAR origin is proxied, gated and edge-cached.
Two facts the host cannot change: a direct job's files that are not yet stored (half verified, or orphaned until the daily sweep) are publicly readable in S3 by their address (ADR 0175 decision 7), and the Worker reads the bucket with its own signed requests, which the bucket policy does not bind.
In December 2026 parallel downloaders overloaded D1 on the data plane (#2975), so no path of a new data-plane host may read D1 on every file request.

## Decision

1. **The host is the Zarr host's twin, and dark until card D5P.**
   `derivatives.nemar.org` in production and `derivatives-test.nemar.org` on staging are served by the one Worker, through a host fork beside the Zarr fork, and the same handlers answer at `/derivativesproxy` on the API and workers.dev hosts.
   The sub-app answers 404 to every request unless `DERIVATIVES_HOSTNAME` is set.
   Only staging's `[env.dev]` table carries the route and the variable; production's route and variable are card D5P's, merged only on the owner's word.
   Paths, words, bounds and answer shapes are declared once in `shared/contract/derivative-host.ts`.
2. **A plain read is redirected to S3, and the bucket policy is the enforcement on that branch.**
   A `GET` of `/{dataset}/{folder}/{path}` with a valid dataset id, a folder the store's grammar matches, a safe path that is not the private runner file, and no allowlisted browser `Origin`, answers 302 to the S3 object before any D1 read and any cache, with `Cache-Control: public, max-age=3600`.
   A private dataset's prefix, and the derivative folder of a dataset whose license tier is `noderiv` or `unknown`, are carved out of the bucket policy (ADR 0145, ADR 0175 decision 8), so S3 refuses the redirected read and the redirect discloses nothing the proxied 404 would not.
   The host adds discovery, browser access and caching, never more than S3 already gives.
3. **A `HEAD` and a browser read are proxied behind the dataset gate and the row.**
   Every `HEAD`, and every other read from an allowlisted origin, is answered by the Worker: the dataset gate, then the dataset's listed rows (the folder must be one), then the folder's public `derivative.json` (the file must be one it lists, or the description itself), then the Workers Cache API, then one read through the location module (`derivativeFileRef`, then `readStoreObject` with the asked range, or `headStoreObject`), never a key built by hand or a second signer.
   Because the Worker's own reads are not bound by the bucket policy, the gate and the row are the enforcement here, and both are checked on every request before any cached byte.
   A file larger than 32 MiB, whole or one range, is redirected instead.
   A read redirected this way is not usable from a browser page, because S3 answers no cross-origin read; ADR 0176 decision 9 accepts that for a signal, and the bound keeps every read a page needs under it.
   A `.bzx` (ADR 0176 decision 9) is `application/zip`; a read of one from an allowlisted origin is proxied only when it asks for exactly one byte range of at most 8 MiB, and any other `GET` of one is redirected.
4. **The index lists stored derivatives only.**
   `/` lists the datasets with a listed derivative; `/{dataset}/` its folders, each with its folder, recipe, recipe version, dataset version, input, profile, key, retention, `reviewed`, `stored_at`, `superseded_at`, `unread_stores`, object count, bytes, and the license and attribution its public description states; `/{dataset}/{folder}/` the files of its public description; `/k/{key}/` and `/k/{key}/{path}` redirect to the folder.
   A derivative is listed only when its dataset passes the quality route's gate (`QUALITY_DATASET_GATE_SQL`: active, public, not concealed, first published, not withdrawn, not tombstoned) with a license tier other than `noderiv` and `unknown`, and its row is `stored` with a null `location` and not past its date (`expires_at`): a takedown dates the row at once (ADR 0174's amendment), and the host stops listing and serving it then (within the 300-second row cache), not at the daily pass that later expires it.
   Anything else answers as absent: 404 `not_found` with `Cache-Control: public, max-age=60`.
   A direct job's files that are not yet stored are therefore never listed, though they stay readable in S3 by their address until stored or swept (ADR 0175 decisions 6 and 7).
   Listings come from D1 and the public `derivative.json`, never from an S3 or R2 listing, and the host writes nothing.
   An index answers JSON, or plain HTML with no script when `Accept` prefers it.
5. **Labels and licenses.**
   A `canary` derivative is public and listed with `reviewed: false`, labeled "Beta" in HTML; every other class is `reviewed: true` (ADR 0174).
   Every HTML page says that results are checked automatically and spot-checked, that not every recording has been looked at by a person, and that a reader who sees something wrong should send a support ticket, with a link to the website's `/support` page.
   (Amended 2026-12-26 by the owner's decision in ADR 0174's amendment of that date; until then the label was "Unreviewed canary" and the pages had no such sentence.)
   A derivative of a `noderiv` or `unknown` dataset is never listed and never proxied, whatever the bucket holds.
6. **Caching keeps D1 off the file path.**
   The gate's public answer is kept 60 seconds; the dataset's rows, each folder's description, a small entry of each folder's license and attribution for the listings, each file's size for a ranged read, and a key's dataset 300 seconds; the `/` listing 60 seconds; a refusal is never kept.
   A listing reads at most four descriptions at once.
   Every entry but the `/` listing carries the tag `nemar-dq-{dataset}`, so the purge that an unpublish, a withdrawal or a concealment already sends for the quality views reaches them.
   No epoch is part of any key (correcting the plan's design note).
   A proxied file is kept by the Zarr host's lifetime for a chunk, one day: a folder is written once and never reused (ADR 0175 decision 2).
7. **CORS, the rate limit and the headers are the Zarr host's.**
   The host uses the Zarr host's origin list and CORS headers, and its per-address data-plane rate-limit bucket on every proxied request, observe-only on a redirect.
   Every answer the Worker writes, redirects, preflights and the rate limiter's 429 included, carries `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`; a file's content type comes from a fixed list, never from S3; every name in an HTML index is escaped.

## Consequences

- Staging serves the store at `derivatives-test.nemar.org` from the deploy that carries card D5; production serves nothing until card D5P, which needs only the route and the variable.
- A plain client's file request never touches D1 or the Worker's cache; a browser's costs D1 at most once a minute a dataset (the gate) and once every five minutes (the rows), plus one S3 read of the description every five minutes a folder.
- A change of visibility, status, concealment or license tier reaches a cached gate within 60 seconds, or at once where the tag purge runs.
- A row that is taken down or past its date stops being listed and served when the dataset's cached rows expire, within 300 seconds, or at once where the tag purge runs; the takedown route does not purge the tag today, so for a takedown the window is the 300 seconds.
- A cold `/{dataset}/` listing reads one public description per listed folder, so a dataset with many reruns costs that many S3 reads every five minutes it is asked for.
- What is public in S3 stays public by its address whatever the host lists: an orphaned or half-verified product, until the sweep; the host's labels and listings are discovery, not access control.
- A store fault is a fixed word: `unavailable` (503) when the bucket cannot be reached (a network failure included), `store_error` (502) when it answers an error or a stored row's description is unreadable.

## Alternatives considered

- **Proxy every read:** every byte of every derivative would pass through Cloudflare, which its terms restrict for large files on a plan below Enterprise (the reason the Zarr host redirects, and ADR 0176 decision 9).
- **Gate the redirect on D1:** a D1 read on every file request, the load that overloaded D1 in December 2026 (#2975), for no protection the bucket policy does not already give.
- **List the folders from S3:** an `s3:ListBucket` per listing, and it would list a direct job's unstored files, which the store never advertises.
- **Key the cache by the dataset's epoch, as the quality route does:** every request would read the epoch from D1 first; the tag purge and the 60-second gate bound staleness without it.
- **Serve the host only once production lights it:** staging could not be tested end to end, and the production route is one line the owner adds when ready.

## Amendment of 2026-12-13: production serves the host

On 2026-12-13 the owner approved serving the production host in release 0.10.75 so the store's documentation can ship.
Production's `routes` adds `derivatives.nemar.org` as a Workers Custom Domain, declared the same way as the Zarr host.
Cloudflare creates the custom domain's DNS record and certificate at deploy.
Production's `[vars]` sets `DERIVATIVES_HOSTNAME` to `derivatives.nemar.org`.
Decisions 2 to 7 apply in production as on staging.

`backend/test/derivatives-host-config.test.ts` pins the route and the variable.
The owner checks for an existing DNS record and confirms custom-domain attachment permissions before deploying.
These pre-deploy checks are outside automated test coverage.

## Amendment of 2026-12-14: a deletion purges the tag

After its D1 batch, a dataset deletion purges `nemar-dq-{dataset}` under the same condition as its public gate purge (ADR 0173): the removed row was public or already absent.
The tag purge is best effort and a failure logs `[quality] cache_purge_failed dataset=<id> cause=delete` without changing the deletion result.
The cases are covered in `backend/test/public-gate-purge-paths.test.ts`.

## Receipts

- Read on nemar-cli `dev` at `b75a65ca`: `backend/src/routes/zarr-data.ts` (the redirect before D1, `isRedirectCandidate`, `s3PublicUrl`, `allowedOrigin`, `corsHeaders`, the Range cache), `backend/src/middleware/rateLimit.ts` (the data-plane bucket and `observeOnly`), `backend/src/routes/quality.ts` (the tag `nemar-dq-{id}`), `backend/src/services/quality-documents.ts` (`QUALITY_DATASET_GATE_SQL`), `backend/src/services/compute-derivatives.ts` (`TAKEDOWN_SQL`), `backend/src/services/compute-product-location.ts` (`derivativeFileRef`, `readStoreObject` with its range), `shared/contract/derivatives.ts` (`DERIVATIVE_FOLDER_RE`, `DERIVATIVE_PUBLIC_PREFIX`) and `shared/contract/derivative-public-view.ts` (`isPrivate`, the public description).
- ADR 0175 decisions 2, 6, 7 and 8; ADR 0176 decisions 6 and 9; ADR 0137 decision 7; ADR 0145; ADR 0174.
- Tested by `backend/test/derivatives-host.test.ts` through the real Worker, a bun:sqlite D1 with every migration and an S3 stand-in that answers `Range`.

## Amendment (release provenance)

The folder answer and page use the public description to identify the recipe, engine and image that made it.
When `GeneratedBy.release` is present, they also name the pipeline release.
