# ADR 0174: In production a stored derivative is kept

**Status:** accepted
**Date:** 2026-12-10
**Accepted:** 2026-12-10
**Owner:** Seyed Yahya Shirazi

Plan derivative-store-direct, card K1.
Supersedes, for production only, the two expiry clauses of [ADR 0123](0123-derivatives-live-in-a-keyed-store-named-by-what-they-read.md) decision 5: "`canary` expires 30 days after it is stored" and "`catalog` ... then expires 30 days after that".
The rest of ADR 0123, its amendments included, stands; staging keeps both clauses.

## Context

ADR 0123 decision 5 gave every derivative a life: a `canary` row is dated 30 days after it is stored, a superseded `catalog` row 30 days after the next promotion, and a `published` row never.
The daily pass marks a row whose date has passed `expired` and deletes its objects, and since ADR 0123's amendment of 2026-12-10 (nemar-cli #3036) it does so even while the owner's `COMPUTE_DERIVATIVES_CRON` is off.
Production runs a build whose daily pass does nothing while that switch is off, so nothing has expired there yet; the next release that carries #3036 would turn expiry on, and the `canary` rows stored from late November on would start to expire 30 days after they were stored.
The derivative store keeps everything produced in production: nothing is locked, but nothing expires it.

## Decision

1. **In production nothing dates a stored derivative for retention.**
   Where `isExactProduction(env)` holds, storing a row leaves `expires_at` NULL, and a promotion that supersedes a `catalog` row (the promoted row's own supersede, and an ancestor's) sets `superseded_at` and leaves `expires_at` NULL.
   No other statement dates a row for retention.
   The three statements are built per environment by `derivativeSql(env)` in `backend/src/services/compute-derivatives.ts`; the exported constants `STORE_ROW_DATED_SQL`, `SUPERSEDE_CATALOG_DATED_SQL` and `SUPERSEDE_ANCESTOR_DATED_SQL` are the dated texts, for every environment but production.
2. **A derivative ends only by its dataset's deletion, or by a later owner-only takedown.**
   A dataset's deletion still dates its `canary` and `catalog` rows to the time of the deletion (`services/deletion.ts`), and the daily pass still marks them `expired` and deletes their objects; a `published` row is kept and the deletion reports it, as before.
   The daily pass's expiry (`EXPIRE_DUE_SQL`), its cleanup of ended rows (`cleanRows`) and the cleanup of `failed` rows are unchanged, so they end what a deletion dated.
   An owner-only takedown of a single derivative ends one (amendment of 2026-12-10 below); no other path removes a stored derivative.
3. **The classes stay, as labels with consequences.**
   `canary` is beta: public, checked automatically and spot-checked, and not promoted by a person (label amended 2026-12-26, below).
   `catalog` is reviewed, and the public quality views read the newest one; a superseded `catalog` row is marked `superseded_at`, is no longer what the public views read, and is kept.
   `published` is the owner's, and the only class a Digital Object Identifier (DOI) may ever follow; no code path mints one, as ADR 0123 decision 5 says.
   A promotion still needs a row that is not due: a row with no date, or with a date still ahead.
4. **Staging keeps ADR 0123's dates.**
   In every environment but production, storing dates a `canary` row 30 days ahead and a supersede dates the superseded row 30 days ahead, as ADR 0123 decision 5 says, so expiry and cleanup keep running somewhere before production depends on them.
5. **The dates production rows already carry are cleared once.**
   Migration `0195_compute_derivatives_keep.sql` sets `expires_at` NULL on every live row (`copying` or `stored`) that is not `published`, has a date, and whose dataset still exists.
   A migration cannot tell the environments apart, so it runs in staging too: staging's existing rows are kept, and its new rows are dated again.
   A deleted dataset's rows have no `datasets` row, keep the date the deletion gave them, and still end.
   `superseded_at` is untouched, and ended rows (`failed`, `expired`) are untouched.
6. **Nothing is locked.**
   No object lock and no bucket lifecycle rule is added, as for the Zarr serving copy: the store is kept by code that does not date it, and an owner's deliberate action can still remove a derivative.

## Consequences

- Production's derivatives bucket only grows, until a takedown or a dataset's deletion; nothing caps its size.
- A superseded `catalog` row costs storage for good; it stays readable by an administrator and is never what a public view reads.
- The `canary` rows of every production run stay, failed experiments included, until the owner takes them down; that is the owner's cleanup to plan.
- Staging and production now differ in retention, so a test of expiry must run with a non-production environment, and a test of keeping with `ENVIRONMENT` exactly `production`.
- An environment that is not exactly `production` dates its rows; a misnamed production would expire, so the environment name stays the switch it already is for the store's crons.
- Migration 0195 runs with or after the deploy that carries `derivativeSql(env).store` and before that build's first daily pass, and no manual sync (`POST /admin/compute/derivatives/sync`) runs between the migration and that deploy, since an older build would date the rows it stores.
  After the production deploy this check must return 0 in production (staging dates its new rows again, decision 4): `SELECT COUNT(*) FROM compute_derivatives WHERE state IN ('copying','stored') AND retention <> 'published' AND expires_at IS NOT NULL AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id)`.

## Amendment 2026-12-10 (plan derivative-store-direct, card K2): the owner's takedown of one derivative

Decision 2's takedown is `POST /admin/compute/derivatives/:key/takedown` (`nemar admin compute derivatives takedown`).

- **Owner only.** The check is the one that guards `published` (`isStoreOwner`), made before any row is read.
- **Only a live, unpublished row.** A `canary` or `catalog` row with no Digital Object Identifier (DOI) that is `copying` or `stored` is taken down; any other row is refused `not_removable`.
  A `published` row is refused because the database never lets one change its state, so the daily pass could never end it.
- **It only dates the row.** One guarded statement sets `expires_at` to now and `taken_down_at` (migration 0199), and the daily pass ends the row as it ends a deleted dataset's: it marks it `expired` and deletes its objects.
  On staging a later supersede keeps a date a row already has, so it never puts off the end.
- **It is final.** A `failed` or `expired` canary is otherwise started again by a later stamp of its key (ADR 0148 decision 10); a row with `taken_down_at` set is never started again, and that stamp is recorded as a duplicate.
- **No free text.** The body is a `category` (`gdpr`, `license`, `defect`, `superseded` or `other`) and an optional `reference` (an issue or ticket id, `^[A-Za-z0-9#:/._-]{1,100}$`).
  A takedown may answer a request under the General Data Protection Regulation (GDPR) and an audit row is long-lived, so the audit row `compute.derivative.takedown` holds the full key and exactly `{category, reference}`, and a log line the key's first twelve digits and the category.

## Alternatives considered

- **Keep ADR 0123's dates and lengthen them:** a longer clock still deletes what the owner wants kept, only later.
- **An R2 object lock or bucket rule:** it would also refuse the owner's deliberate takedown and a dataset's deletion, which must still end a derivative.
- **Keep every environment's derivatives:** staging would then never run expiry, the path a dataset's deletion still uses in production.
- **Date production rows far in the future:** a date that means "never" hides the decision in a constant; NULL already means "not due" to every reader, promotion included once decision 3 holds.

## Receipts

- ADR 0123 decision 5 and its amendment of 2026-12-10 (nemar-cli #3036).
- ADR 0148 decision 10 (a `failed` or `expired` canary key may start again), unchanged.
- `backend/test/compute-derivatives-keep.test.ts`: a production canary kept past 31 days, a superseded `catalog` row kept, a child's promotion that raises its parent and supersedes the parent's older `catalog` row without a date, a deleted dataset's rows ended, staging's dates, and the migration.

## Amendment 2026-12-26: a public pipeline result is labeled beta, never unreviewed

The owner decided on 2026-12-26 that a public `canary` derivative is labeled "Beta" and that nothing NEMAR shows calls it unreviewed.
A run covers more than 1,000 datasets, so no person can look at every recording: the pipeline's checks carry the weight, the owner spot-checks results, and a reader who sees something wrong sends a support ticket.
The word "unreviewed" said only what had not happened; the beta label and the sentence beside it on the public host ([ADR 0178](0178-the-public-derivative-host-is-the-zarr-hosts-twin-and-lists-only-stored-derivatives.md) decision 5) say what is checked and where to report a fault.
Because nobody can look at every recording, the checks have to be sound before a result is public.

The retention word `canary`, the classes and their consequences, and the machine field `reviewed` (`false` for a `canary`) keep their names and values, so no contract changes.
