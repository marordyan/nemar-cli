# ADR 0192: A recipe is admitted by the release that names it, and a third-party provider is an entry of trust settings in the owner policy

**Status:** accepted
**Date:** 2026-12-16
**Owner:** Seyed Yahya Shirazi
**Amends:** ADR 0190 (a release that names a recipe the compiled traits lack is not refused), and, once its third-party decisions are accepted, ADR 0134 decisions 6 and 8 and ADR 0122 decision 2

## Context

[A pipeline release is a manifest stored under its image digest, and the owner policy names the current one](0190-a-pipeline-release-is-a-manifest-stored-under-its-image-digest.md) lets a new image change a recipe's version, engine and step map without a nemar-cli release, but a new recipe still needs one: promote refuses a manifest that names a recipe the compiled table lacks (`unknown_recipe`), and a dozen run paths look a recipe up by name in that table.
On 2026-12-16 the owner asked for a plan for adding recipes and for third-party recipes, with nemarOrg/nemar-process#194 (`nemar-import`) as the first case; today that pull request cannot pass its own checkpoint pin test, and an image that includes it could not be promoted at all.
The owner's decisions of 2026-12-15 hold: no new table, the owner policy carries pointers, release objects live in the `COMPUTE_RECORDS` bucket, and production promotion is the owner's command.
Four D1 tables, the derivative folder grammar and the launch specification accept a recipe name only of the characters `a-z`, `0-9` and `-`.

## Decision

**First party (accepted).**

1. **A recipe id has one namespace, and its provider is its first token.**
   A recipe id matches `^[a-z][a-z0-9-]{0,63}$`; the text before its first hyphen is its provider, a provider id has no hyphen, and `nemar` is first party.
   No id contains a slash.
   Product labels (ids without hyphens) must be unique within a release and against the compiled entries.
   The manifest parser enforces all three at admission.
2. **A first-party recipe that no compiled entry names is admitted by the owner's promote of a release that names it.**
   It is an owner-class change of the release diff, so the promote asks `--accept`, and the policy version the promote writes, with its note naming the added recipes, is the record.
   Binding a canary candidate also requires the owner's `--accept` if its diff against the current release or the compiled fallback adds such a recipe.
   A refusal writes no policy version, so an administrator cannot dispatch the unbound digest.
   No policy key, pointer member, table or migration is added for it.
3. **NEMAR's traits for such a recipe are one fixed, compiled set.**
   It runs only when an administrator names one dataset (or on the eligible queue, which is an administrator's command), never from the daily dispatcher; it takes the floor's CPU grant, is never sized from the serving index, writes no derivative signal, and is held to the policy's result limits.
   A recipe that needs other traits waits for the manifest's `resources` under NEMAR's ceilings, or gets a compiled entry in a nemar-cli release.
4. **A run reads its recipe from its own release.**
   Every reader of a run (the sync's record check, the runner's rebuild, progress, keying, result limits) resolves the recipe from the release its job's image digest is bound to, with the compiled traits or the fixed set of decision 3; a name-only lookup answers only the compiled traits.
   A transient release read defers the decision until a later attempt.
5. **Its products stay private until NEMAR publishes a version.**
   The public store takes only the recipe versions its rule lists, and moving that rule to the manifest, with the owner's consent recorded in a policy version, is a later release's.
6. **A Worker reads the next release's keys.**
   The policy's read schema discards `pipelines.providers` and any unknown member of `pipelines.release`; the write schema stays strict.
   A 0.10.78 policy write drops those settings when a later Worker wrote them.
   Re-apply them after rolling forward.

**Third party (proposed; each item waits on the owner's answer to the questions the design lists).**

7. **A provider is one entry of `pipelines.providers`, keyed by its provider id.**
   The entry holds pointers and settings only: status (`active`, `suspended`, `revoked`), a contact, the source repository, the image and SIF repositories it may publish under, its signing identity, issuer and repository claim, its current release pointer, the recipe ids the owner admitted, its allowed inputs and executors, its ceilings, the runner pools that may claim its jobs, its visibility ceiling, and the record of its onboarding.
8. **Its releases are admitted by the verifying workflow with the identity its entry names, and promoted by the owner.**
   An unsigned print is never admitted for a third party.
   A release run's facts are read from its job's digest, as first party's are, and a provider pointer binds a digest as `pipelines.release` does.
9. **Its jobs run only where they are trusted.**
   A third-party job runs on its provider's image, on a public dataset whose license tier permits derivatives, claimed only by a runner of its provider's pools, and run only by a runner whose own host-local trust table lists the provider.
10. **Every step is the owner's, and revocation is a policy version.**
    Onboarding, each promotion, a change of signing identity or image repository, and publication are each a policy version; suspension or revocation stops admission, promotion, dispatch and claims at once.

## Consequences

- A first-party image that adds a recipe reaches dispatch with an admit, an image placement on the runner hosts (owner step O7) and a promote with `--accept`, with no nemar-cli release; nemar-process's checkpoint tests stop comparing a recipe's map with nemar-cli's.
- Until P11 is deployed in an environment, an image whose print names a recipe the compiled table lacks cannot be promoted there at all, so nemar-process merges such a recipe only after P11 is in the release that environment will run.
- A release-only recipe is deliberately limited (CPU, administrator runs, private products); lifting a limit is a manifest field read in a later release or a compiled entry, never a hand-edited copy of the provider's facts.
- A rollback of the pointer to a release that lacks the recipe makes it undispatchable (`recipe_not_in_release`), while its earlier runs keep reading their own release.
- The namespace rule replaces the decoupling design's `<provider>/<pipeline>`, which would have rebuilt four tables; it costs the hyphen in provider ids.
- Third parties add obligations NEMAR does not have today: a published contract under a permissive license (nemar-cli's license does not allow vendoring), a provider agreement, a review checklist, per-host trust configuration, and a takedown path for a revoked provider's products.
- The policy holds 65,536 characters, room for tens of providers; past that, a table is the honest answer, by its own ADR.

## Alternatives considered

- **A compiled registry entry per new recipe.** It keeps the lockstep for every new recipe, the coupling ADR 0190 removed for versions.
- **A `pipelines.recipes.<id>` policy entry with owner-set traits.** A second place a recipe is named, which a pointer rollback does not move, and one more key every older Worker reads as unreadable; resources belong in the manifest under NEMAR's ceilings.
- **A new recipe as a provider-class change (no `--accept`).** A new pipeline id is a new claim NEMAR makes about datasets, so the owner accepts it.
- **`<provider>/<pipeline>` ids.** A migration rebuilding `compute_pipeline_stamps`, `compute_derivatives`, `compute_pipeline_documents` and `compute_quality_documents`, and changes to the folder grammar and the launch specification, for no capability the hyphen rule lacks.
- **Server-pushed runner trust.** A runner host's operator would run images they never agreed to; the host-local table keeps the last decision with the person who owns the machine.
- **A providers table.** Rejected while the policy has room, by the owner's decision of 2026-12-15.

## Receipts

The owner's request of 2026-12-16 and decisions of 2026-12-15 and 2026-11-27; advisory design D10 (`recipes-and-providers.md`) and the decoupling design, revision 2, sections 2, 4 and 5; nemarOrg/nemar-process#194; ADR 0190, ADR 0177, ADR 0178, ADR 0174, ADR 0134 and ADR 0133; the recipe CHECK constraints of migrations 0117, 0143, 0156 and 0157.
