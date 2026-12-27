# ADR 0196: "Private" means pre-published in this repository

**Status:** accepted
**Date:** 2026-12-25
**Owner:** Seyed Yahya Shirazi

## Context

The database (`datasets.visibility`), the API, GitHub and the CLI call a dataset that is not public "private".
The word misleads: the open archive holds such a dataset only on its way to publication (ADR 0194, decision 8), and data that is meant to stay private belongs in NEMAR Private, a separate product at private.nemar.org.

## Decision

1. **In this repository `private`, said of a dataset, means pre-published**: uploaded, meant to be published, not public yet.
   Some older datasets do not fit this yet (ADR 0194, decision 9).
   Other rows have the value too: a published dataset that was unpublished (ADR 0125) or withdrawn (ADR 0064), and an `xx` sandbox, which is never published.
2. **The value and the identifiers are not renamed.**
   `visibility = 'private'`, the API's fields and the CLI's output stay as they are.
3. **Prose says "pre-published".**
   Documentation, mail and new messages to people use it, and say once that the tools show it as "private".
   Existing CLI and website texts change only when they are edited for another reason.
4. **NEMAR Private is named in full.**
   "The private site", `services/private-auth.ts`, `shared/contract/private-site.ts` and the `private` sessions belong to that product, not to pre-published datasets.
5. **`visibility` does not say where the files are**; `storage_location` does (ADR 0194).
   Nor does it say whether the GitHub repository is private: an anonymous deposit is `public` with a private repository (ADR 0065).

## Consequences

- Readers of the code have to know this one sentence, so `AGENTS.md` has it.
- No migration, no change to the API, and released CLIs go on working.
- For a while people read "private" in the tools and "pre-published" in the documentation; [Pre-published datasets](https://docs.nemar.org/platform/pre-published-data/) explains it.

## Alternatives considered

- **Rename the value to `prepublished`:** a migration of every row, a break for each released CLI and for the website, and GitHub would still say "private".
- **Rename only what the CLI prints:** the printed word would no longer be the one that `--json`, the API and GitHub show.
- **Change nothing:** depositors have taken "private" for private hosting.

## Receipts

- Owner's direction of 2026-12-25; ADR 0194, decision 8.
