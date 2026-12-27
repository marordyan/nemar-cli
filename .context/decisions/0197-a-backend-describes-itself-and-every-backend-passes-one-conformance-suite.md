# ADR 0197: A backend describes itself at a well-known path, and every backend passes one conformance suite

**Status:** proposed
**Date:** 2026-12-25
**Owner:** Seyed Yahya Shirazi

Issue #2738, epic #2737.

Refines [ADR 0114](0114-an-authenticated-data-host-is-read-through-the-clis-own-remote-and-credential-helper.md), as [ADR 0162](0162-the-default-data-host-derives-from-the-api-host.md) left it (how a client learns what a data host serves; where a key may go is unchanged), and [ADR 0136](0136-nemars-design-principles-and-what-a-third-party-must-do-to-connect.md) (its principle P1, for a backend).
It supersedes nothing.

## Context

NEMAR datasets are served by two backends: nemar-api, and the authenticated data host of ADR 0114.
Their manifests list files in the same form, but their paths, their dataset ids and the way their catalogs are paged differ.
The command-line interface (CLI) knows those differences in code: it asks nemar-api first and takes its 404 to mean "try the data host", whose paths it also spells out.
A third backend, or a new capability of one of the two, would be another special case in every client.

## Decision

1. **A backend describes itself at `GET /.well-known/nemar-backend`, on its own origin.**
   The answer is a descriptor of the contract `nemar-backend`, version 1.0.0: its name and version, its OpenAPI document, the credentials it takes, which dataset ids may be its own, its capabilities, and the path of each route a client needs.
   `shared/contract/backend.ts` is the contract: its text, its types and the parser a client reads by.
   It imports nothing, so a backend in another repository copies it byte for byte.
   `shared/contract/backend-descriptor.schema.json` judges a descriptor for a third party's validator; the module names the three places where the two differ.
2. **The descriptor is open and holds no absolute address.**
   A backend reads no credential to build it, and answers the same bytes to everyone.
   Every address in it is a path on the backend's own origin, so it cannot send a client, or a key, anywhere else.
   The API key still goes only to the origins the CLI itself lists (ADR 0114, ADR 0162), and a descriptor adds none.
   It does not say where a backend keeps its bytes (ADR 0194).
3. **A client builds the address of a dataset's current manifest from the descriptor and the catalog item alone.**
   `datasets.current_ref` is a JSON Pointer into the item's answer to the ref that fills `{ref}` of the manifest route: nemar-api's item names its latest version.
   Without it, the manifest route's `?ref={ref}` query is left out, and the route itself is the current state: the data host's is its default branch.
   `datasets.list` says in the same way where the catalog list holds its entries, their ids and their names, and how its pages are asked for and followed.
   A client never takes part of a list for the whole: an entry that cannot be the backend's is counted, and stopping before the last page is reported.
   The contract caps the size of the descriptor alone, so a client bounds the bytes it reads of every answer, the list, the item and the manifest included, and stops with an error, never with a partial answer, when it reaches its bound.
   That bound is the client's own, because the manifest of a large dataset is rightly large.
   Both backends fit with the routes they already had.
4. **The CLI routes a dataset id by the descriptors' `datasets.ids`, and then by asking.**
   `ids` is data, not a regular expression: a count of digits after either a list of prefixes, or the lengths a prefix may have and the prefixes that are never used.
   A match says only that the backend may be asked for the id; only a 200 of its catalog item route proves that it holds it.
   A 404 there is "not here" and "not yours" alike.
   A 401 is neither: no credential was sent, or the one that was sent was refused, which is also nemar-api's answer to a refused key for a pre-published dataset.
   No list of who holds which id is kept anywhere.
   A data host's descriptor is fetched only by a signed-in run that needs that backend, so ADR 0114's rule stands: a signed-out run never asks a data host.
5. **Every backend passes one conformance suite, and declares a capability only when the suite has cases for it.**
   The suite of a contract version lives beside the contract and is copied with it, as the Zarr suite is (ADR 0124, decision 3).
   nemar-api declares `catalog` and `manifest` and nothing else: it serves no git and no object by its key on its own origin.
   The `git`, `objects` and `files` cases are therefore defined by the authenticated data host's conformance, and nemar-api passes them by not declaring them.
   The contract states every rule the suite enforces: a case asks for nothing that `backend.ts` does not say, so a rule changes there first.
6. **`agreements` is a slot, empty on every backend until an agreement exists.**
   It will list the agreements a read requires, for data use agreements, which open data may carry too.
7. **What a minor version adds, an older client ignores; what it would misread is a major version.**
   A client leaves out the fields, route names, capabilities and credentials it does not know, and reads the rest.
   So a minor version may add any of these, on one condition: its new capability brings route names of its own, and never changes what a known word or a known route means.
   A client left with no credential it knows sends that backend none, ever.
   An unknown way of paging, or of guarding the OpenAPI document, is refused, because the client could not act on what is left.
   A client that meets another major says so in one sentence and does not guess.

## Consequences

- Another backend connects by serving one document and passing one suite, and no client gets a branch for it.
- The contract is a public interface: a route or a field that a descriptor names cannot move without the descriptor, and a mistake in version 1 lasts as long as version 1 does.
- A new kind of credential is a minor version: an older client goes on with the ones it knows, or without any.
- The parser does not say what it left out, so a backend that relies on a new word tells people elsewhere to update.
- A client makes one more request to a backend, which an edge cache may answer for five minutes; a changed descriptor can be that late.
- The descriptor is under the API's rate limiter and maintenance mode, unlike the OpenID Connect discovery document (ADR 0119): during maintenance there is nothing for a client to read either.
- nemar-api answers it under every name of its API host, a dev build's `workers.dev` name included, and as an unrouted 404 under the legacy `/nemar` mount, where its paths would be wrong.

## Alternatives considered

- **Keep the differences in the CLI:** each client, and each version of it, would have to know each backend; that is the state this ends.
- **One registry of dataset ids and backends:** it would have to be written by every backend, and for a data host it would tell strangers which datasets exist.
- **Read the routes from each backend's OpenAPI document:** the data host's is behind sign-in, and neither says which route is the manifest.
- **Absolute addresses in the descriptor:** a compromised or mistaken descriptor could then point a client that holds a key at another origin.
- **Give both backends the same paths:** new routes on both, and the old ones kept for released CLIs.
- **A regular expression for the dataset ids:** a client would run a pattern it did not write against text it did not write, and one that backtracks hangs it; a list of prefixes says all that either backend needs.
- **Refuse a word the client does not know:** one new credential or capability would then cut off every released CLI from the backend that declares it.
- **A capability declared on the backend's own word:** a client would find out that it does not hold when a read fails.

## Receipts

- `shared/contract/backend.ts`, `shared/contract/backend-descriptor.schema.json`, `backend/src/routes/backend-descriptor.ts`.
- `test/backend-contract.unit.test.ts` (one table that judges the parser and the schema, and a descriptor of the data host's shape) and `backend/test/backend-descriptor.test.ts` (nemar-api's own, through the Worker, down to its manifest).
- `shared/contract/backend-conformance/`, `test/backend-conformance.unit.test.ts` and `backend/test/backend-conformance.test.ts` (the suite, each of its cases made to fail, and nemar-api's own run of it).
