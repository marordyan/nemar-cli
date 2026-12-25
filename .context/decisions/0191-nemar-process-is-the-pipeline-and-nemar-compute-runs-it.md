# ADR 0191: nemar-process is the pipeline and nemar-compute is whatever runs it; they meet only at the result contract

**Status:** accepted
**Date:** 2026-12-16
**Owner:** Seyed Yahya Shirazi
**Refines:** The dispatch modules in ADR 0118 decision 10 gain a role name, and ADR 0190's provider and release terms gain their place in the result contract.

**Terms.** A **pipeline** is the processing implementation that turns inputs into declared records and products.
A **provider** owns and releases a pipeline.
A **recipe** is a named, versioned computation offered by a pipeline.
A **release** is a provider's image, identified by its digest, with the manifest it prints; NEMAR admits it as an object keyed by that digest, and a policy version binds it for use (ADR 0190).
An **executor** takes a launch specification and runs the job.
A **runner** is an executor that claims work from NEMAR and runs it on a registered host.
A **launch specification** is the versioned job instruction NEMAR sends to the launcher.
A **result contract** is the format and verification rules NEMAR uses to accept a run's output.

## Context

The owner decided on 2026-12-16: “nemar-process is the pipeline; nemar-compute, or any other thing, is what can run it; we accept the result in this format.”
Today the nemar-process tree ships both the processing code and the launcher (`nemar-runner`).
The boundary assigns responsibility by function so a packaging choice does not dictate what a provider or executor must own.

## Decision

- **nemar-process is NEMAR's pipeline provider today.** It owns its recipes and their versions, the processing engine, the image, and the manifest the image prints and the provider signs.
  ADR 0190 admits version 0 on the owner's word and plans version 1 admission through a workflow that verifies the signed manifest.
  The policy binding requires the CUDA image digest and may also record a CPU image digest.
  Third-party providers, expected from 0.10.79 or later, own the same pipeline responsibilities.
  The provider has no say in where or how a job runs.
- **nemar-compute names the executor role.** Any executor that runs a job from the launch specification fills it, including self-hosted `nemar-runner`, the Tapis/Expanse path, and future third-party compute.
  The executor schedules and runs the launcher, carries out staging with the resources NEMAR assigns, and uploads to the addresses NEMAR provides.
  NEMAR's dispatcher stages the serving index for the launcher to fetch (ADR 0141) and sizes floor-job memory (ADR 0163), and NEMAR decides the upload destinations and signs every upload address (ADR 0175).
  It runs the indicated recipe without deciding what the recipe computes.
  In nemar-cli the dispatch side serves this role through [runner queuing](../../backend/src/services/compute-runner-queue.ts), the [Tapis adapter](../../backend/src/services/tapis/client.ts), and the [launch](../../shared/contract/compute-launch.ts) and [runner](../../shared/contract/compute-runner.ts) contracts.
  The [local stack](../../backend/scripts/compute-local-stack.ts) is a stand-in for NEMAR's control plane that a runner can target.
- **NEMAR defines and checks the result contract.** The only handoff for accepting the outcome is the declared result format, regardless of the executor.
  It includes the [launcher's files and document schemas](../../shared/contract/compute-launch.schema.json) (`result.json`, `provenance.json`, `manifest.json`, and `launcher.log`) and the records and products declared by the recipe.
  [Person-submitted `python` jobs](../../backend/src/services/compute-submit.ts) have no recipe or provider, and the result contract applies to them too.
  NEMAR enforces file counts, size limits, and the closed `OutputsRequest` in the [output request checker](../../backend/src/services/compute-outputs.ts) and checks job and launch provenance, declared paths, byte counts, and hashes in the [result verifier](../../backend/src/services/compute-verify.ts).
  Recipe records must satisfy their declared schemas and checks, including [recipe identity](../../shared/compute-recipes.ts) and applicable [data-quality record checks](../../shared/contract/data-quality.ts).
  Result verification compares storage checksums when available, and direct products must pass the content checks of ADR 0175 before they are stored as derivatives.
  NEMAR's [derivative store](../../backend/src/services/compute-derivatives.ts) derives the [derivative key](../../shared/contract/derivatives.ts) under ADR 0123, using the serving-index digest as specified by ADRs 0140 and 0141.
  The job's recorded image digest binds the run to its release under ADR 0190 and serves as provenance alongside the derivative key.
  ADR 0177 keeps the run on its stamp and the job schema frozen.
  NEMAR refuses results outside the declared format without translating them.

## Consequences

Adding an executor that implements the launch specification and result contract requires no nemar-process change.
Adding a pipeline that conforms to those contracts requires no executor change.
A result earns trust through the applicable contract checks and its bound release, independently of which executor produced it.

The following implementation dependencies remain after 0.10.78:

- The nemar-process tree still ships both processing and the `nemar-runner` launcher.
- The public store still uses compiled recipe-version allowlists in the [public-view contract](../../shared/contract/derivative-public-view.ts).
- The gateway still mirrors the floor's [memory constants](../../backend/src/services/compute-floor-memory.ts) under ADR 0163.
- [nemar-cli CI](../../.github/workflows/test.yml) still checks out nemar-process `dev` for the observation schema, the Tapis queue template, and the memory rule.
- Terminal exit declarations stay compiled if signed-manifest admission slips to 0.10.79.
- The serving-index trait, result limits, and signals trait still come from the [compiled recipe registry](../../shared/compute-recipes.ts).
- `COMPUTE_RUNTIME_IMAGE` still serves [person-submitted Python jobs](../../backend/src/services/compute-submit.ts) and the runner launch-configuration check.
- The website's dataset page still names `nemar-ica` explicitly.
- The owner still places each release's Singularity Image Format (SIF) file on every runner with automatic pulling disabled, and runners still use their existing trust constants.

## Alternatives considered

- **Let the pipeline pick its executor.** That would tie a recipe release to an execution environment and require provider changes to add an executor.
- **Let executors return their own formats.** NEMAR would need per-executor adapters and acceptance rules, and the same declared run could be judged differently by executor.

## Receipts

- [ADR 0118: The compute gateway records every tenant job and keeps the ledger in Expanse service units](0118-the-compute-gateway-records-every-tenant-job-and-keeps-the-ledger-in-expanse-service-units.md)
- [ADR 0121: A job names its executor and its accounting class, and a workstation runner pulls its work](0121-a-job-names-its-executor-and-its-accounting-class-and-a-workstation-runner-pulls-its-work.md)
- [ADR 0122: One OCI image runs under Apptainer or Docker from one digest](0122-one-oci-image-runs-under-apptainer-or-docker-from-one-digest.md)
- [ADR 0123: Derivatives live in a keyed store, named by what they read](0123-derivatives-live-in-a-keyed-store-named-by-what-they-read.md)
- [ADR 0140: A run handed the serving index names it in its derivative key](0140-a-run-handed-the-serving-index-names-it-in-its-derivative-key.md)
- [ADR 0141: The dispatcher stages the serving index, and the launch specification is version 2](0141-the-dispatcher-stages-the-serving-index-and-the-launch-specification-is-version-2.md)
- [ADR 0163: A floor runner job's memory is sized from its own dataset](0163-a-floor-runner-jobs-memory-is-sized-from-its-own-dataset.md)
- [ADR 0175: A pipeline product is uploaded once, straight into a public store beside its dataset's Zarr copy](0175-a-pipeline-product-is-uploaded-once-into-a-public-store-beside-its-datasets-zarr-copy.md)
- [ADR 0177: A pipeline run is one stamp row, and `compute_jobs` is frozen](0177-a-pipeline-run-is-one-stamp-row-and-compute-jobs-is-frozen.md)
- [ADR 0190: A pipeline release is a manifest stored under its image digest, and the owner policy names the current one](0190-a-pipeline-release-is-a-manifest-stored-under-its-image-digest.md)
