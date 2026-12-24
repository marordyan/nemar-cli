/**
 * Where the deployed nemarDatasets/.github workflows are, for the tests that read them.
 *
 * `NEMAR_DATASET_WORKFLOW_LIVE` names the deployed `onboard-openneuro.yml`; CI sets it to the
 * sparse checkout the `unit-pure` job makes (relative values resolve against the repo root).
 * Unset, a sibling checkout of nemarDatasets/.github is looked for instead. Other deployed
 * workflows that are not authored here (`approve-publication.yml`) are read from the same
 * directory and follow the same checkout discovery rules.
 *
 * On pull requests, CI supplies JSON in NEMAR_DATASET_WORKFLOW_PARITY_CHANGES listing
 * paths changed from the base to the tested merge commit, relative to the repo
 * root. An unset or blank value means strict parity. The ADR "Cross-repo parity compares
 * pre-release branches, never `main`" addresses the analogous problem for a counterpart
 * that has a pre-release branch.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
/** CI sets this on PRs only. An empty JSON list means the PR changed no paths. */
export const PARITY_CHANGES_ENV_VAR = "NEMAR_DATASET_WORKFLOW_PARITY_CHANGES";

/** Set by the `unit-pure` job to the sparse checkout it made. */
export const LIVE_ENV_VAR = "NEMAR_DATASET_WORKFLOW_LIVE";
export const declaredRaw = process.env[LIVE_ENV_VAR];

/** The declared deployed onboarding copy, or null when the variable is unset or blank. */
export const DECLARED_PATH =
  declaredRaw && declaredRaw.trim() !== ""
    ? isAbsolute(declaredRaw)
      ? declaredRaw
      : join(REPO_ROOT, declaredRaw)
    : null;

/**
 * Where a `.github` checkout is likely to sit for a developer.
 *
 * This repo is usually a WORKTREE (`epic-import-observability/`, `skew-fix/`, ...)
 * rather than `nemar-cli/` itself, so the search is relative to the repo root
 * whatever it is called. Only consulted when the variable is unset.
 */
export const SIBLING_CANDIDATES = [
  join(REPO_ROOT, "..", ".github", ".github", "workflows", "onboard-openneuro.yml"),
  join(REPO_ROOT, "..", "dot-github", ".github", "workflows", "onboard-openneuro.yml"),
  join(REPO_ROOT, "..", "..", ".github", ".github", "workflows", "onboard-openneuro.yml"),
];

/** The deployed `onboard-openneuro.yml`, or null when there is no checkout to read. */
export const DEPLOYED_ONBOARD: string | null =
  DECLARED_PATH ?? SIBLING_CANDIDATES.find((p) => existsSync(p)) ?? null;

/** Another deployed workflow, beside the onboarding copy; null exactly when that is null. */
export const deployedWorkflow = (name: string): string | null =>
  DEPLOYED_ONBOARD === null ? null : join(dirname(DEPLOYED_ONBOARD), name);

/**
 * Report a visible skip for an authoring file unchanged by the PR.
 * Changed files and push runs compare against live. Callers check that any
 * declared live file exists independently, even when parity skips.
 */
export function skipUnchangedParity(localPath: string): boolean {
  const declaredChanges = process.env[PARITY_CHANGES_ENV_VAR]?.trim();
  if (!declaredChanges) return false;
  let changedPaths: unknown;
  try {
    changedPaths = JSON.parse(declaredChanges);
  } catch (error) {
    throw new Error(`${PARITY_CHANGES_ENV_VAR} must be valid JSON`, { cause: error });
  }
  if (!Array.isArray(changedPaths) || changedPaths.some((path) => typeof path !== "string")) {
    throw new Error(`${PARITY_CHANGES_ENV_VAR} must be a JSON array of paths`);
  }
  const authoringPath = relative(REPO_ROOT, localPath);
  if (changedPaths.includes(authoringPath)) return false;
  console.warn(
    `Skipping deployed parity for ${authoringPath}: unchanged from the pull request base.`,
  );
  return true;
}

/** Compare both copies byte for byte and explain the first difference against live. */
export function deployedMatch(
  localPath: string,
  livePath: string,
  remedy = `Copy the authoring file ${relative(REPO_ROOT, localPath)} into nemarDatasets/.github.`,
): { ok: true; text: string } | { ok: false; message: string } {
  const local = readFileSync(localPath);
  const live = readFileSync(livePath);
  const text = local.toString("utf8");
  if (local.equals(live)) return { ok: true, text };

  const authoringLines = text.split("\n");
  const deployedLines = live.toString("utf8").split("\n");
  const longer = authoringLines.length >= deployedLines.length ? authoringLines : deployedLines;
  const line = longer.findIndex((_, i) => authoringLines[i] !== deployedLines[i]);
  const detail =
    line === -1
      ? "The bytes differ even though the decoded UTF-8 text is the same."
      : `First difference at line ${line + 1}:\n  authoring: ${JSON.stringify(authoringLines[line])}\n  deployed:  ${JSON.stringify(deployedLines[line])}`;
  return {
    ok: false,
    message: `${localPath} differs from ${livePath}.\n${detail}\n\nThe deploy is a whole-file copy, so any difference is a difference in what runs. ${remedy}`,
  };
}
