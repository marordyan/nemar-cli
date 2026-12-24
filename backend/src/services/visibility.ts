/**
 * Dataset visibility transition (extracted from routes/admin/fleet.ts's
 * PATCH /datasets/:id/visibility handler, epic #967 phase 4 / #971).
 *
 * Orchestrates the multi-surface, reversible visibility flip that both the
 * admin visibility route and the new withdraw/restore services need: GitHub
 * repo visibility -> S3 deny-list carve-out -> D1 `visibility` column ->
 * repo-spec enforcement (public locks main, private opens it) -> collaborator
 * reconcile mirror. GitHub and S3 are reverted on a later-stage failure so the
 * three surfaces never end up disagreeing; D1 is the last write, so a D1
 * failure triggers reverting GitHub and S3. A private target then purges the
 * data plane's cached public gate answer (ADR 0173); a failed purge is
 * returned in `gatePurge` and never reverts anything. Each surface's prior state is read
 * first: a surface already at the target is not written, and a revert restores
 * only what this call changed, to its recorded prior value (ADR 0125: a dataset
 * can be private on every surface already and still be run through here).
 *
 * Named `applyDatasetVisibility` (not `transitionDatasetVisibility`) because
 * s3.ts already has a private, differently-scoped function of that name (the
 * bucket-policy read-modify-write retry loop this function calls into via
 * markDatasetPrivate/markDatasetPublic).
 *
 * Deliberately transport-agnostic: returns a structured result rather than a
 * Response, so routes/admin/fleet.ts can reconstruct its exact pre-existing
 * JSON error shapes, and services/withdraw.ts can just check `.ok`. Audit
 * logging is left to the caller (the action name/details differ per caller:
 * "repo_visibility_changed" for the direct route vs "dataset_withdrawn" for
 * the withdraw service).
 */

import { parseStorageLocation } from "../../../shared/storage-location.js";
import type { Bindings } from "../types/bindings.js";
import { FIRST_PUBLICATION_STAMP_SQL, expectedRepoVisibility } from "./anonymity.js";
import type { PolicyWriteSource } from "./bucket-policy.js";
import { centralCheckDispatchOn } from "./central-check-dispatch";
import { purgeQualityCache } from "./cloudflare.js";
import {
  NOT_TURNED_PUBLIC,
  claimDirectPublication,
  releaseDirectPublication,
} from "./direct-publication.js";
import { getDatasetsToken } from "./github-auth.js";
import { ensureRepoToSpec, getRepoPrivate, setRepoVisibility } from "./github.js";
import { bidsValidationGatesPublication } from "./mirror-bids-validation.js";
import { readReviewIntent } from "./pr-review-eligibility.js";
import { refuseMoveBegun, refuseUnpromoted } from "./prepublish.js";
import { type GateDefer, type GatePurgeOutcome, purgePublicGate } from "./public-gate.js";
import { MAY_TURN_PUBLIC_SQL } from "./public-root-entry.js";
import { mirrorReconcileRemovals, resolveRepoCollaborators } from "./repo-spec.js";
import {
  assertPublicationCanBeUndone,
  hasPublicRead,
  markDatasetPrivate,
  markDatasetPublic,
  s3OptionsFromEnv,
} from "./s3.js";
import {
  alertIfPolicyFull,
  notifyIfPolicyNearCap,
  policyWriteContext,
} from "./storage-policy-alert";

export type VisibilityTransitionResult =
  | {
      ok: true;
      repoName: string;
      specEnforcement?: Awaited<ReturnType<typeof ensureRepoToSpec>>;
      /** Set when repo-spec enforcement failed or did not run; the flip itself succeeded. */
      specWarning?: string;
      /**
       * The purge of the data plane's cached public gate answer (ADR 0173), for a private target;
       * absent for a public one. A `failed` purge does not undo the flip: every surface stays private,
       * and the caller reports the failure (`gatePurgeError`), never a clean success.
       */
      gatePurge?: GatePurgeOutcome;
    }
  | {
      ok: false;
      /** `not_promotable`: its data is under `prepublish/`, so it cannot be public (ADR 0194). */
      stage: "not_found" | "no_repo" | "invalid_repo" | "not_promotable" | "github";
      error: string;
    }
  | { ok: false; stage: "s3"; error: string; githubReverted: boolean; revertError?: string }
  | {
      ok: false;
      stage: "db";
      error: string;
      githubReverted: boolean;
      s3Reverted: boolean;
      revertError?: string;
    };

async function setDatasetPublicity(
  env: Bindings,
  datasetId: string,
  visibility: "public" | "private",
  source: PolicyWriteSource = "dataset",
): Promise<void> {
  try {
    if (visibility === "public") {
      await markDatasetPublic(s3OptionsFromEnv(env), datasetId, policyWriteContext(env), source);
    } else {
      await notifyIfPolicyNearCap(
        env,
        await markDatasetPrivate(s3OptionsFromEnv(env), datasetId, policyWriteContext(env)),
      );
    }
  } catch (err) {
    await alertIfPolicyFull(env, err);
    throw err;
  }
}

/**
 * {@link changeVisibility}, and for a public target only while no move of the dataset's files to or from
 * `prepublish/` is under way, and with none beginning meanwhile (`direct-publication.ts`, #3323).
 */
export async function applyDatasetVisibility(
  env: Bindings,
  datasetId: string,
  visibility: "public" | "private",
  opts: { defer?: GateDefer } = {},
): Promise<VisibilityTransitionResult> {
  if (visibility === "private") return changeVisibility(env, datasetId, visibility, opts, null);
  const claim = await claimDirectPublication(env.DB, datasetId);
  try {
    return await changeVisibility(env, datasetId, visibility, opts, claim);
  } finally {
    if (claim !== null) await releaseDirectPublication(env.DB, claim);
  }
}

/**
 * Apply a visibility transition to a dataset: GitHub repo + S3 bucket policy +
 * D1 `visibility` column + repo-spec enforcement, with revert-on-failure at
 * every later stage. Mirrors the pre-extraction inline handler in fleet.ts
 * exactly; see that file for the resulting HTTP response shapes.
 */
async function changeVisibility(
  env: Bindings,
  datasetId: string,
  visibility: "public" | "private",
  /** `defer`: the request's `waitUntil`, for the gate purge's delayed second attempt (ADR 0173). */
  opts: { defer?: GateDefer },
  /** That it may be made public now, from {@link claimDirectPublication}. */
  claim: string | null,
): Promise<VisibilityTransitionResult> {
  const db = env.DB;

  const dataset = await db
    .prepare(
      "SELECT dataset_id, storage_location, github_repo, visibility, anonymous, source FROM datasets WHERE dataset_id = ?",
    )
    .bind(datasetId)
    .first<{
      dataset_id: string;
      storage_location: string;
      github_repo: string | null;
      source: string | null;
      visibility: string;
      anonymous: number | null;
    }>();

  if (!dataset) {
    return { ok: false, stage: "not_found", error: "Dataset not found" };
  }
  if (!dataset.github_repo) {
    return { ok: false, stage: "no_repo", error: "Dataset has no GitHub repository" };
  }
  const repoName = dataset.github_repo.split("/")[1];
  if (!repoName) {
    return { ok: false, stage: "invalid_repo", error: "Invalid repository format" };
  }

  if (visibility === "public") {
    const refusal = refuseUnpromoted(dataset);
    if (refusal) return { ok: false, stage: "not_promotable", error: refusal.error };
    if (claim === null) {
      return { ok: false, stage: "not_promotable", error: refuseMoveBegun(datasetId).error };
    }
  }
  // A dataset at `prepublish` is private by the policy's static entry and has nothing under `<id>/`,
  // so making it private writes no policy: an entry for it would only take up the cap. One whose
  // files are being moved may have some at `<id>/`, and gets its carve-out like any other. The entry of one
  // that still has old files there is not taken out by anybody (`public-root-entry.ts`).
  const hasOwnCarveOut = parseStorageLocation(dataset.storage_location) !== "prepublish";

  // The repository does not always mirror the catalog row. An anonymous
  // deposit (#1407) is public in the catalog and private on GitHub, so taking
  // the requested catalog visibility as the repository's target would publish
  // the depositor's entire git history -- author names, commit identities,
  // their own dataset_description.json -- while the catalog kept reporting
  // them as concealed. `expectedRepoVisibility` is the one rule both this and
  // the drift report read.
  const isPrivate =
    expectedRepoVisibility({ visibility, anonymous: dataset.anonymous }) === "private";
  const targetS3Private = visibility === "private";
  const pat = await getDatasetsToken(env);

  // Read what each surface IS before changing any of it. The revert paths put back exactly what
  // this call changed, to the value it had, and never infer a prior state from the target: a
  // dataset left half-private by an earlier bare flip (nm000289) is private on GitHub and S3
  // already, and "the opposite of the target" for it is public, which a revert must never reach.
  const ghPrior = await getRepoPrivate(repoName, pat);
  if (!ghPrior.ok) {
    return {
      ok: false,
      stage: "github",
      error: `Failed to read the repository's current visibility: ${ghPrior.error}`,
    };
  }
  const priorRepoPrivate = ghPrior.isPrivate;
  let priorS3Private: boolean;
  try {
    priorS3Private = !hasOwnCarveOut || !(await hasPublicRead(s3OptionsFromEnv(env), datasetId));
  } catch (s3ReadError) {
    const msg = s3ReadError instanceof Error ? s3ReadError.message : String(s3ReadError);
    // Nothing has been changed yet, so there is nothing to revert.
    return {
      ok: false,
      stage: "s3",
      error: `Failed to read the S3 policy: ${msg}`,
      githubReverted: true,
    };
  }

  // A failure of the database below puts the policy back, so ask now whether that would fit.
  if (visibility === "public" && priorS3Private) {
    try {
      await assertPublicationCanBeUndone(s3OptionsFromEnv(env), datasetId, db);
    } catch (undoError) {
      await alertIfPolicyFull(env, undoError);
      return {
        ok: false,
        stage: "s3",
        error: undoError instanceof Error ? undoError.message : String(undoError),
        githubReverted: true,
      };
    }
  }

  let githubChanged = false;
  if (priorRepoPrivate !== isPrivate) {
    const ghResult = await setRepoVisibility(repoName, isPrivate, pat);
    if (!ghResult.ok) {
      return {
        ok: false,
        stage: "github",
        error: `Failed to set repository to ${visibility}: ${ghResult.error}`,
      };
    }
    githubChanged = true;
  }

  let s3Changed = false;
  if (priorS3Private !== targetS3Private) {
    try {
      await setDatasetPublicity(env, datasetId, visibility, "direct_publication");
      s3Changed = true;
    } catch (s3Error) {
      const s3Msg = s3Error instanceof Error ? s3Error.message : String(s3Error);
      console.error(`WARNING: Failed to update S3 policy for ${datasetId}:`, s3Msg);
      // The S3 write may have partly landed; GitHub is put back only if THIS call moved it.
      const revertResult = githubChanged
        ? await setRepoVisibility(repoName, priorRepoPrivate, pat)
        : { ok: true as const, error: undefined };
      return {
        ok: false,
        stage: "s3",
        error: s3Msg,
        githubReverted: revertResult.ok,
        revertError: revertResult.ok ? undefined : revertResult.error,
      };
    }
  }

  // Revert only the stages this call changed, to their recorded prior values.
  async function revertAfterDbFailure(errorDetails: string): Promise<VisibilityTransitionResult> {
    const ghRevertResult = githubChanged
      ? await setRepoVisibility(repoName, priorRepoPrivate, pat)
      : { ok: true as const, error: undefined };

    let s3Reverted = true;
    if (s3Changed) {
      s3Reverted = false;
      try {
        await setDatasetPublicity(env, datasetId, priorS3Private ? "private" : "public");
        s3Reverted = true;
      } catch (s3RevertError) {
        console.error(`S3 policy revert failed for ${datasetId}:`, s3RevertError);
      }
    }

    return {
      ok: false,
      stage: "db",
      error: errorDetails,
      githubReverted: ghRevertResult.ok,
      s3Reverted,
      revertError: ghRevertResult.ok ? undefined : ghRevertResult.error,
    };
  }

  // D1 is the last write; a row already at the target is left alone.
  let rowChanged = false;
  if (dataset.visibility !== visibility) {
    try {
      const dbUpdateResult = await db
        .prepare(
          // Stamping the first publication of the depositor's identity is part
          // of the same statement that makes the row public: the triggers refuse
          // a row that is both anonymous and stamped, and an anonymous deposit
          // goes public without being attributed, which is what the CASE inside
          // FIRST_PUBLICATION_STAMP_SQL expresses.
          //
          // It is made public only while its files are at rest at its public root (#3323): the claim
          // keeps a move from beginning, and this holds for one that began after the claim ran out.
          `UPDATE datasets SET visibility = ?${
            visibility === "public" ? `, ${FIRST_PUBLICATION_STAMP_SQL}` : ""
          } WHERE dataset_id = ?${
            visibility === "public"
              ? ` AND EXISTS (SELECT 1 FROM datasets d WHERE d.id = datasets.id AND ${MAY_TURN_PUBLIC_SQL})`
              : ""
          }`,
        )
        .bind(visibility, datasetId)
        .run();

      if (!dbUpdateResult.success || dbUpdateResult.meta.changes === 0) {
        const errorDetails =
          dbUpdateResult.meta.changes === 0
            ? visibility === "public"
              ? NOT_TURNED_PUBLIC
              : "Dataset not found in database"
            : "Database update did not succeed";
        console.error(
          `CRITICAL: Failed to update database visibility for ${datasetId}. GitHub is now ${visibility} but database is out of sync.`,
        );
        return await revertAfterDbFailure(errorDetails);
      }
    } catch (dbError) {
      const msg = dbError instanceof Error ? dbError.message : String(dbError);
      console.error(`CRITICAL: Exception updating database visibility for ${datasetId}:`, msg);
      return await revertAfterDbFailure(msg);
    }
    rowChanged = true;
  }

  // Every surface is private now; drop the data plane's cached public answer first (ADR 0173), because
  // it is what still serves files. Run for a row that was already private too, which costs one purge.
  // A failure is retried inside, recorded, and returned; it never reverts the flip, because a revert
  // would make the dataset public on every surface to fix one cache entry. Unpublish and withdraw
  // usually stop before reaching here on a re-run, so the retry of a lost purge is
  // `nemar admin dataset doctor purge-gate <id>`, which every `gate_purge_error` names.
  const gatePurge =
    visibility === "private"
      ? await purgePublicGate(env, datasetId, "private", { defer: opts.defer })
      : undefined;

  // The row is private now: drop its quality views from Cloudflare's cache. After the write, best
  // effort, never throws (ADR 0137 decision 7). This is the purge of an unpublish and of a withdrawal,
  // both of which flip the row here first; a resumed withdrawal finds the row private and was purged
  // by the flip of its first attempt.
  if (rowChanged && visibility === "private") await purgeQualityCache(env, datasetId, "private");

  // Enforce the target repo spec for the new visibility (epic #713): public ->
  // lock main (branch + tag ruleset, green-gated) + reconcile collaborators;
  // private -> remove the branch ruleset + reconcile. The required pull-request
  // review follows the row (ADR 0107). Non-fatal: visibility is already changed
  // at GitHub/S3/D1.
  let specEnforcement: Awaited<ReturnType<typeof ensureRepoToSpec>> | undefined;
  let specWarning: string | undefined;
  try {
    const { ownerLogin, approvedWriters } = await resolveRepoCollaborators(db, datasetId);
    specEnforcement = await ensureRepoToSpec(repoName, pat, {
      // `isPrivate`, not `visibility`: the second is what the CATALOG ROW is
      // becoming and the first is what the REPOSITORY is. They differ for an
      // anonymous deposit, and passing the row's value here takes the
      // published-repo branch -- locking `main` behind a pull-request ruleset
      // on a private repository, which is how a depositor loses the ability to
      // commit their restored attribution (#1408). The same literal was a bug
      // in the publication orchestrator; an exhaustive scan found this one.
      bidsGatesRuleset: bidsValidationGatesPublication(dataset),
      installShims: !centralCheckDispatchOn(env, repoName),
      visibility: isPrivate ? "private" : "public",
      // The row after the update above, so a dataset made public and reviewed is given the
      // required review and one made private has it taken off (ADR 0107). The owner's switch
      // (PR_REVIEW_AUTO_REQUIRE) gates only the addition of the requirement: with it off a
      // reviewed dataset's review ruleset is left as it is, and a removal is asked for anyway.
      review: await readReviewIntent(env, datasetId),
      collaborators: { ownerLogin, approvedWriters },
    });
  } catch (specError) {
    console.error(`Repo-spec enforcement failed for ${datasetId} (non-fatal):`, specError);
    specWarning = `Repo-spec enforcement did not run: ${
      specError instanceof Error ? specError.message : String(specError)
    }`;
  }
  const failedSteps = Object.entries(specEnforcement?.steps ?? {})
    .filter(([, step]) => step.status === "failed")
    .map(([name, step]) => (step.detail ? `${name} (${step.detail})` : name));
  if (failedSteps.length > 0) {
    specWarning = `Repo-spec enforcement steps failed: ${failedSteps.join(", ")}`;
  }
  // Mirror reconcile removals into D1 (own try/catch; flags a divergence).
  await mirrorReconcileRemovals(db, datasetId, specEnforcement?.reconcile);

  return { ok: true, repoName, specEnforcement, specWarning, gatePurge };
}
