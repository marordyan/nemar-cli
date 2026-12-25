/**
 * Upload pipeline: dataset creation and data-transfer steps.
 *
 * Steps print their own output and never call process.exit (the command sequencer
 * owns exits). The data-transfer step (step 9) keeps its decisions apart from what
 * it prints: `copyAnnexedToRemote` decides from git-annex's own records and returns
 * data, and `transferAnnexedData` turns that data into output, progress records and
 * cleanup.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import ora, { type Ora } from "ora";
import { annexKeyDeclaredSize, annexKeyFieldSize } from "../../../shared/annex-key.js";
import type { UploaderPreflight } from "../../../shared/identifier-screen-report.js";
import { StorageLocationError, isStagedObjectsPrefix } from "../../../shared/storage-location.js";
import { requestUploadCredentials } from "../api/data.js";
import {
  type PreflightRecording,
  createDataset,
  getDataset,
  recordDepositAttestation,
} from "../api/datasets.js";
import { ApiError, errorDetail } from "../api/errors.js";
import type { DepositAttestation } from "../attestation.js";
import { printStepFailure } from "../cli-output.js";
import { type LocalDatasetConfig, writeLocalConfig } from "../dataset-config.js";
import { displayName, isPrintableInCommand } from "../display-name.js";
import { acceptGitHubInvitation, configureGitHubRemote } from "../git-annex/github.js";
import { PRIME_MIN_FILE_BYTES, primeIndexStat } from "../git-annex/index-prime.js";
import {
  configureLargefiles,
  ensureGitAnnexInitialized,
  gitAnnexAdd,
  initDataset,
  isGitAnnexDataset,
  replaceDefaultAnnexDescription,
  unstageTrackedPaths,
} from "../git-annex/init.js";
import {
  ANNEX_SIZE_THRESHOLD_BYTES,
  describeAnnexSizeThreshold,
  isCaseVariantData,
} from "../git-annex/policy.js";
import {
  type ExpectedRemotes,
  expectedFromS3Config,
  listedPlaceProblem,
} from "../git-annex/remote-verify.js";
import { ensureLocalMainBranch, getCurrentBranch } from "../git-annex/repo-state.js";
import { runCommand } from "../git-annex/run-command.js";
import {
  type S3Credentials,
  TEST_S3_ENDPOINT_ENV,
  annexRemoteExists,
  annexUuidPreflightAction,
  awsCredentialEnv,
  buildS3RemoteArgs,
  clearAnnexCredentials,
  configureS3Remote,
  fetchOriginAnnexBranch,
  preflightBucketAnnexUuid,
  toS3Credentials,
} from "../git-annex/s3-remote.js";
import {
  type OutputState,
  batchSetKeysAbsent,
  batchSetKeysPresent,
  copyPathsToAnnexRemote,
  getRemoteUuid,
  listAnnexedKeys,
} from "../git-annex/transfer.js";
import {
  SIZE_CHECK_VALID_TEXT,
  type UploadProgress,
  clearSizeChecked,
  clearStepCompleted,
  fingerprintAnnexedFiles,
  hasFileListChanged,
  initUploadProgress,
  isSizeCheckFresh,
  isStepCompleted,
  markFileUploaded,
  markSizeChecked,
  markStepCompleted,
  writeUploadProgress,
} from "../upload-progress.js";
import { describeInactivityDuration, persistSpinnerWarning } from "./inactivity.js";
import {
  type ListInventory,
  type RemoteInventory,
  type SizeCheck,
  type WrongSizeFile,
  checkSizes,
  s3Inventory,
} from "./remote-inventory.js";
import {
  type CredentialLease,
  DEFAULT_MAX_REFRESHES,
  DEFAULT_REFRESH_MARGIN_MS,
  EXPIRED_ON_ARRIVAL,
  MAX_FRUITLESS_REFRESHES,
  RENEW_ATTEMPTS,
  type RenewRetryHandler,
  credentialsReceivedLine,
  describeLeaseLength,
  isExpiredCredentialError,
  isTransientRenewError,
  leaseFromResponse,
  planCopyBatches,
  renewRetryDelayMs,
  renewRetryLine,
  renewedLeaseFor,
} from "./s3-copy-session.js";
import { type DatasetInfo, FAIL, type Step, ok } from "./types.js";

export interface UploadFileEntry {
  path: string;
  size: number;
  type: "metadata" | "data";
  /** Working-tree mtime; drives upload-progress change detection (#884). */
  mtimeMs?: number;
}

function trackingInactivityWarning(idleMs: number): string {
  return [
    "Warning: local git-annex tracking has produced no stdout or stderr for",
    `${describeInactivityDuration(idleMs)}. git-annex is still running and may be reading a large file.`,
    "Wait, or interrupt and rerun the upload; earlier completed batches remain resumable.",
  ].join(" ");
}

function persistOptionalSpinnerWarning(spinner: Ora | null, warning: string): Ora | null {
  if (!spinner) {
    console.log(chalk.yellow(`  ${warning}`));
    return null;
  }
  return persistSpinnerWarning(spinner, warning);
}

/**
 * Record index stat data for the data files in `targets` whose recorded size reaches
 * `minBytes`, so git can tell they are unchanged without streaming them through
 * `git-annex filter-process` (ADR 0100, {@link primeIndexStat}). `when` says which
 * entries the call is for: the ones an earlier run left in the index, before the add
 * checks them, or the ones the add just staged. Returns false only when the repository's
 * configuration could not be checked or put back, which fails the step; anything else
 * leaves the files to be read the old way and says so.
 */
async function primeLargeDataFiles(
  absolutePath: string,
  targets: ReadonlyArray<{ path: string; size: number }>,
  minBytes: number,
  when: "before" | "after",
  hooks: {
    onSuspended?: (chunk: number) => void;
    chunkPaths?: number;
    stream?: NodeJS.WritableStream;
  } = {},
): Promise<boolean> {
  const large = targets.filter((f) => f.size >= minBytes).map((f) => f.path);
  if (large.length === 0) return true;
  const spinner = ora({
    text:
      when === "before"
        ? "Checking large data files an earlier run left in the index..."
        : `Recording index stat data for ${countDataFiles(large.length)} of ${describeBytes(minBytes)} or more...`,
    ...(hooks.stream ? { stream: hooks.stream } : {}),
  }).start();
  const result = await primeIndexStat(absolutePath, large, {
    ...(hooks.onSuspended ? { onSuspended: hooks.onSuspended } : {}),
    ...(hooks.chunkPaths === undefined ? {} : { chunkPaths: hooks.chunkPaths }),
    onProgress: (done, total) => {
      spinner.text = `Recording index stat data for large data files (${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")})...`;
    },
  });
  if (result.status === "error") {
    spinner.fail(result.error);
    return false;
  }
  if (result.status === "skipped") {
    spinner.warn(describePrimeSkip(result.reason, result.primed));
    return true;
  }
  if (result.primed === 0) {
    spinner.stop();
    return true;
  }
  // `primed` counts the files handed to git; one that changed since it was tracked is
  // checked but keeps zero stat data, so the line speaks of the unchanged ones.
  spinner.succeed(
    when === "before"
      ? `Checked ${countDataFiles(result.primed)} of ${describeBytes(minBytes)} or more that an earlier run left in the index; the add need not re-read the unchanged ones`
      : `Checked ${countDataFiles(result.primed)} of ${describeBytes(minBytes)} or more against the index; git need not re-read the unchanged ones`,
  );
  return true;
}

/**
 * The warning for a priming that stopped early: how many files it did record, when it got
 * that far, and that git reads the rest the old way. Exported for unit tests.
 */
export function describePrimeSkip(reason: string, primed?: number): string {
  const what =
    primed && primed > 0
      ? `Index stat data was recorded for ${countDataFiles(primed)} before it stopped; the other large data files`
      : "Large data files";
  return `${what} will be re-read by git through git-annex filter-process (${reason})`;
}

/**
 * A size in binary units, the one way the upload says one: "1 GiB", "512 MiB" for an exact
 * multiple (a threshold), "48.2 GiB", "12.3 MiB" otherwise, and "512 bytes" below 1 KiB. Never
 * "GB", so one file is never shown in two units.
 */
function describeBytes(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (unit < units.length - 1 && Math.round(value * 10) / 10 >= 1024) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${bytes.toLocaleString("en-US")} bytes`;
  return Number.isInteger(value)
    ? `${value.toLocaleString("en-US")} ${units[unit]}`
    : `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * Extract repo full name from github_url (e.g., "https://github.com/nemarDatasets/nm000123").
 * Validate URL format: must be a valid GitHub URL with owner/repo pattern.
 * Returns null when the URL doesn't match (caller prints the failure).
 */
export function parseRepoFullName(githubUrl: string | undefined): string | null {
  const repoMatch = githubUrl?.match(/github\.com\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)/);
  return repoMatch ? repoMatch[1].replace(/\.git$/, "") : null;
}

/** Ensure .nemar/ is gitignored (internal config, not dataset content). Warn-and-continue. */
export function ensureGitignoreHasNemar(absolutePath: string): void {
  try {
    const gitignorePath = resolve(absolutePath, ".gitignore");
    let gitignoreContent = "";
    if (existsSync(gitignorePath)) {
      gitignoreContent = readFileSync(gitignorePath, "utf-8");
    }
    if (!gitignoreContent.includes(".nemar/")) {
      const newContent = gitignoreContent
        ? `${gitignoreContent.trimEnd()}\n.nemar/\n`
        : ".nemar/\n";
      writeFileSync(gitignorePath, newContent);
    }
  } catch (gitignoreErr) {
    console.log(
      chalk.yellow(`  Warning: Could not update .gitignore: ${errorDetail(gitignoreErr)}`),
    );
  }
}

/**
 * Say so when the identifier preflight did not reach the dataset (ADR 0087). It warns and never
 * fails the upload: nothing gates on the record (the publication screen is the check that holds),
 * so stopping an upload over it would invent a refusal. But it is never silent, because an
 * absent record reads, correctly, as "no preflight on record", and the uploader should know.
 */
export function warnUnrecordedPreflight(
  sent: UploaderPreflight | undefined,
  outcome: PreflightRecording | { error: unknown },
): boolean {
  if (sent === undefined) return false;
  if (
    "identifier_preflight_recorded" in outcome &&
    outcome.identifier_preflight_recorded === true
  ) {
    return false;
  }
  // Four different facts, each said as itself: the call failed; the record was refused at the
  // door; the server took it and could not store it; or the server never mentioned it, which is
  // what a backend that predates the preflight does (it drops the field without a word).
  let why: string;
  if ("error" in outcome) why = `the request failed: ${errorDetail(outcome.error)}`;
  else if (outcome.identifier_preflight_refused) {
    why = `the server refused it (${outcome.identifier_preflight_refused})`;
  } else if (outcome.identifier_preflight_recorded === false) {
    why = "the server could not store it; running the upload again records it";
  } else why = "this NEMAR server does not record it";
  console.log(
    chalk.yellow(
      `  Warning: the identifier preflight was not recorded with your attestation (${why}).`,
    ),
  );
  console.log(
    chalk.dim("  The upload continues; NEMAR screens the dataset again before publication."),
  );
  return true;
}

/** Step 6: Create a new dataset in the backend, or resume an existing one. */
export async function createOrResumeDataset(
  absolutePath: string,
  options: { description?: string; datasetId?: string },
  datasetName: string,
  dataFiles: UploadFileEntry[],
  existingConfig: LocalDatasetConfig | null,
  attestation?: DepositAttestation,
  identifierPreflight?: UploaderPreflight,
): Promise<Step<DatasetInfo>> {
  let datasetInfo: DatasetInfo;

  // Check if this is a resume (existing local config was read by showUploadPlan)
  const isResume = existingConfig !== null;

  let spinner: Ora;

  if (isResume) {
    // Step 6: Resume existing dataset upload
    spinner = ora(`Resuming upload for ${existingConfig.dataset_id}...`).start();

    try {
      // Verify dataset still exists on backend (throws ApiError if not found)
      await getDataset(existingConfig.dataset_id);

      // Presigned URLs are requested adaptively in Step 9 (not upfront)
      datasetInfo = {
        dataset_id: existingConfig.dataset_id,
        ssh_url: existingConfig.ssh_url,
        s3_prefix: existingConfig.s3_prefix,
        github_url: existingConfig.github_url,
        upload_urls: {},
        s3_config: existingConfig.s3_config,
      };

      spinner.succeed(`Resuming upload: ${datasetInfo.dataset_id}`);
    } catch (error) {
      printStepFailure(spinner, "Failed to resume upload", error);
      if (error instanceof ApiError && error.statusCode === 404) {
        console.log(
          chalk.yellow("  The dataset may have been deleted. Try uploading as a new dataset."),
        );
        console.log(chalk.dim(`  Remove ${absolutePath}/.nemar to start fresh.`));
      }
      return FAIL;
    }

    // A resume from a local config never reaches the create call, so the attestation answered
    // at the prompt, and the preflight of the files about to be sent, are recorded here instead
    // (ADR 0087). The server's own resume path (a dedup hit on create) records both the same way.
    if (attestation) {
      try {
        const recorded = await recordDepositAttestation(datasetInfo.dataset_id, {
          attestation,
          identifier_preflight: identifierPreflight,
        });
        warnUnrecordedPreflight(identifierPreflight, recorded);
      } catch (error) {
        console.log(
          chalk.yellow(
            `  Warning: the deposit attestation could not be recorded on resume: ${errorDetail(error)}`,
          ),
        );
        warnUnrecordedPreflight(identifierPreflight, { error });
      }
    } else {
      // The preflight is recorded WITH the attestation; without one it has nowhere to go.
      warnUnrecordedPreflight(identifierPreflight, {
        identifier_preflight_recorded: false,
        identifier_preflight_refused: "preflight-without-attestation",
      });
    }
  } else {
    // Step 6: Create new dataset in backend with file manifest
    spinner = ora("Creating dataset in NEMAR...").start();

    try {
      const response = await createDataset({
        name: datasetName,
        description: options.description,
        files: dataFiles.map((f) => ({ path: f.path, size: f.size, type: f.type })),
        attestation,
        // Undefined on a call with no preflight, and `JSON.stringify` drops it then.
        identifier_preflight: identifierPreflight,
        // Undefined unless `--dataset-id` was given, and `JSON.stringify` drops
        // an undefined value, so an ordinary upload's body is unchanged by this
        // option existing. Never defaulted: a dataset id is allocated, and the
        // one reserved-band exception is something an operator asks for by name.
        dataset_id: options.datasetId,
      });

      datasetInfo = {
        dataset_id: response.dataset.dataset_id,
        ssh_url: response.dataset.ssh_url,
        s3_prefix: response.dataset.s3_prefix,
        github_url: response.dataset.github_url,
        upload_urls: response.upload_urls || {},
        s3_config: response.s3_config,
      };

      // Save local config for potential resume
      const localConfig: LocalDatasetConfig = {
        dataset_id: datasetInfo.dataset_id,
        github_url: datasetInfo.github_url,
        ssh_url: datasetInfo.ssh_url,
        s3_prefix: datasetInfo.s3_prefix,
        s3_config: datasetInfo.s3_config,
        created_at: new Date().toISOString(),
      };
      writeLocalConfig(absolutePath, localConfig);

      spinner.succeed(
        response.resumed
          ? `Resumed existing dataset: ${datasetInfo.dataset_id}`
          : `Dataset created: ${datasetInfo.dataset_id}`,
      );
      // One call for both answers, so the warning cannot be dropped from either.
      warnUnrecordedPreflight(identifierPreflight, response);
      if (!response.resumed) {
        // Wait for IAM policy propagation (AWS is eventually consistent)
        // This initial wait helps reduce retry attempts during upload
        await new Promise((resolve) => setTimeout(resolve, 10000));
      }
    } catch (error) {
      printStepFailure(spinner, "Failed to create dataset", error);
      return FAIL;
    }
  }

  return ok(datasetInfo);
}

/** Step 6b: Accept the GitHub repository invitation (warns and continues on failure). */
export async function acceptRepoInvitation(datasetInfo: DatasetInfo): Promise<Step> {
  const spinner = ora("Accepting GitHub repository invitation...").start();

  const repoFullName = parseRepoFullName(datasetInfo.github_url);

  if (!repoFullName) {
    spinner.fail("Invalid GitHub repository URL from backend");
    console.log(chalk.red(`  Received: ${datasetInfo.github_url || "(empty)"}`));
    console.log(chalk.red("  Expected format: https://github.com/owner/repo"));
    console.log();
    console.log("This may indicate a backend issue. Please contact support.");
    return FAIL;
  }

  const inviteResult = await acceptGitHubInvitation(repoFullName);
  if (inviteResult.accepted) {
    if (inviteResult.alreadyCollaborator) {
      spinner.succeed("Already a collaborator on this repository");
    } else {
      spinner.succeed("GitHub invitation accepted");
    }
  } else {
    spinner.warn("Could not auto-accept invitation");
    console.log(chalk.yellow(`  ${inviteResult.error}`));
    console.log();
    console.log("You may need to accept the invitation manually:");
    console.log(chalk.cyan(`  https://github.com/${repoFullName}/invitations`));
    console.log();
    // Continue anyway - user can accept manually
  }
  return ok();
}

/** Step 7: Initialize git-annex (init, largefiles, adjusted-branch note, .gitignore). */
export async function initializeAnnexDataset(
  absolutePath: string,
  author: { name: string; email: string } | undefined,
): Promise<Step> {
  const spinner = ora("Initializing git-annex dataset...").start();

  const isExistingDataset = await isGitAnnexDataset(absolutePath);
  if (!isExistingDataset) {
    const createResult = await initDataset(absolutePath, { author });
    if (!createResult.success) {
      printStepFailure(spinner, "Failed to initialize git-annex dataset", createResult.error);
      return FAIL;
    }
  }

  // Ensure git-annex is initialized (handles both new and existing datasets)
  const gitAnnexResult = await ensureGitAnnexInitialized(absolutePath);
  if (!gitAnnexResult.success) {
    printStepFailure(spinner, "Failed to initialize git-annex", gitAnnexResult.error);
    return FAIL;
  }

  // A repository initialized by an older CLI (or by hand) carries git-annex's
  // default `user@host:/path` description, which the push below would publish
  // in uuid.log (#1399). Replace it before anything is pushed.
  const description = await replaceDefaultAnnexDescription(absolutePath);
  if (!description.success) {
    printStepFailure(
      spinner,
      "Failed to set a non-identifying git-annex description",
      description.error,
    );
    return FAIL;
  }

  // Configure largefiles pattern
  const largefilesResult = await configureLargefiles(absolutePath);
  if (!largefilesResult.success) {
    spinner.warn("Could not configure largefiles pattern");
    console.log(chalk.dim(`  ${largefilesResult.error}`));
  }

  spinner.succeed("git-annex dataset initialized");
  if (description.changed) {
    console.log(chalk.dim("  Replaced the repository's user@host:/path annex description (#1399)"));
  }

  // Inform user that the adjusted branch name is normal
  const postInitBranch = await getCurrentBranch(absolutePath);
  if (postInitBranch?.startsWith("adjusted/")) {
    console.log(chalk.dim(`  Note: Your local branch is "${postInitBranch}".`));
    console.log(
      chalk.dim("  This is normal; it keeps files unlocked so you can work with them directly."),
    );
    console.log(chalk.dim('  Pushes will go to the "main" branch on GitHub automatically.'));
  }

  ensureGitignoreHasNemar(absolutePath);
  return ok();
}

/** Step 8: Configure the GitHub remote and ensure the local branch is "main". */
export async function configureRemotes(
  absolutePath: string,
  datasetInfo: DatasetInfo,
  options: { yes?: boolean },
): Promise<Step> {
  const spinner = ora("Configuring GitHub remote...").start();

  const githubResult = await configureGitHubRemote(absolutePath, datasetInfo.ssh_url);
  if (!githubResult.success) {
    printStepFailure(spinner, "Failed to configure GitHub remote", githubResult.error);
    return FAIL;
  }

  spinner.succeed("GitHub remote configured");

  // Step 8b: Ensure local branch is named "main"
  const branchOk = await ensureLocalMainBranch(absolutePath, { yes: options.yes });
  if (!branchOk) {
    return FAIL;
  }
  return ok();
}

/**
 * What a failed read-only git call says: its own message, then how it ended. A call
 * killed by a signal (137 is SIGKILL, the out-of-memory killer's) prints nothing, so the
 * exit status is the only account of what happened.
 */
function commandFailure(command: string, stderr: string, exitCode: number): string {
  const detail = stderr.trim();
  return detail
    ? `${detail} (${command} exited ${exitCode})`
    : `${command} failed (exit status ${exitCode})`;
}

/**
 * Paths currently tracked by git, read from the index (`git ls-files -z`).
 * No content access, so this is cheap at any dataset size. Throws on git
 * failure so callers fail loudly instead of deciding from an empty set.
 */
export async function listTrackedPaths(absolutePath: string): Promise<Set<string>> {
  const { stdout, stderr, exitCode } = await runCommand(["git", "ls-files", "-z"], {
    cwd: absolutePath,
  });
  if (exitCode !== 0) {
    throw new Error(commandFailure("git ls-files", stderr, exitCode));
  }
  return new Set(stdout.split("\0").filter(Boolean));
}

/**
 * Annexed working-tree files; with `remote`, only those whose content the
 * location log records as present at that remote. Log/index reads only --
 * no content access and no network.
 */
export async function listAnnexedPaths(
  absolutePath: string,
  remote?: string,
): Promise<Set<string>> {
  // NUL-separated: a file name may contain a newline, and a newline-split list turns
  // it into two bogus paths that `git annex copy` then rejects as pathspecs.
  const args = remote
    ? ["git", "annex", "find", "--in", remote, "--print0"]
    : ["git", "annex", "find", "--include", "*", "--print0"];
  const { stdout, stderr, exitCode } = await runCommand(args, { cwd: absolutePath });
  if (exitCode !== 0) {
    throw new Error(commandFailure("git annex find", stderr, exitCode));
  }
  return new Set(stdout.split("\0").filter(Boolean));
}

export { parsePathKeys } from "../git-annex/transfer.js";

/**
 * The keys of the current tree that the location log records at `remote` (a name or a uuid),
 * read from the git-annex branch without contacting the remote. Keys are asked for directly,
 * NUL-separated as in {@link listAnnexedKeys}: no path is involved, so a file name with a
 * newline cannot drop its key. Throws when git-annex cannot be read, so no caller decides
 * from an empty set.
 */
export async function listImportedKeysAtRemote(
  absolutePath: string,
  remote: string,
): Promise<Set<string>> {
  const { stdout, stderr, exitCode } = await runCommand(
    ["git", "annex", "find", "--in", remote, "--format=${key}\\000"],
    { cwd: absolutePath },
  );
  if (exitCode !== 0) {
    throw new Error(
      `Could not read the NEMAR location log: ${commandFailure("git annex find", stderr, exitCode)}`,
    );
  }
  return new Set(stdout.split("\0").filter(Boolean));
}

/**
 * Annexed working-tree files the location log does NOT record at `remote`: the
 * complement of `listAnnexedPaths(path, remote)` within `listAnnexedPaths(path)`,
 * in one walk. When `paths` is supplied, the literal pathspecs scope the answer
 * to those paths so each bounded upload batch need not rescan the whole dataset.
 * Any matching option makes git-annex consider every annexed file rather than
 * only those whose content is present, so `--not --in` alone is enough; adding
 * `--include '*'` to it costs about 1.6 times as much for the same answer.
 * Measured on 10,000 annexed files against a directory remote: 3.7 s against 6.1 s
 * with nothing recorded at the remote, 3.65 s against 5.75 s with everything
 * recorded there. (Absolute times move between runs of the same machine; the ratio
 * does not.) No content access and no network.
 */
export async function listAnnexedPathsNotAt(
  absolutePath: string,
  remote: string,
  paths?: string[],
): Promise<Set<string>> {
  const args = paths
    ? [
        "git",
        "--literal-pathspecs",
        "annex",
        "find",
        "--not",
        "--in",
        remote,
        "--print0",
        "--",
        ...paths,
      ]
    : ["git", "annex", "find", "--not", "--in", remote, "--print0"];
  const { stdout, stderr, exitCode } = await runCommand(args, { cwd: absolutePath });
  if (exitCode !== 0) {
    throw new Error(commandFailure("git annex find", stderr, exitCode));
  }
  return new Set(stdout.split("\0").filter(Boolean));
}

/**
 * The files the git-annex add must cover: everything still needing upload
 * PLUS any data file git does not currently track, regardless of what the
 * progress file claims (#884 review). A progress file can outlive the git
 * state it describes (deleted .git, partial rsync of the dataset to another
 * node); a file marked "uploaded" but untracked would otherwise be skipped
 * by the targeted add AND silently omitted by `git annex copy` (which exits
 * 0 for files it does not consider annexed), leaving content with no
 * location-log record anywhere while the upload reports success.
 * Re-adding such files is content-addressed, so a re-put is harmless; the
 * point is re-establishing the location log.
 */
export function computeAddTargets<T extends { path: string }>(
  filesToUpload: T[],
  dataFiles: T[],
  trackedPaths: Set<string>,
): T[] {
  const targets = [...filesToUpload];
  const seen = new Set(filesToUpload.map((f) => f.path));
  for (const file of dataFiles) {
    if (!trackedPaths.has(file.path) && !seen.has(file.path)) {
      targets.push(file);
      seen.add(file.path);
    }
  }
  return targets;
}

/** Upload-local git-annex add workers; separate from the S3-copy `--jobs` value. */
export const DEFAULT_UPLOAD_ANNEX_JOBS = 4;

/**
 * Hand the data files to git-annex, with the CLI's reading of the policy
 * authoritative for the files where git-annex cannot read it.
 *
 * git-annex's `include=` and `exclude=` globs are case-sensitive, so `UPPER.EDF`,
 * `Mixed.Edf` and `X_MOTION.tsv` are not data to it by name, while the upload plan
 * (`shouldAnnex`, which folds case) has promised them to S3. Measured with the
 * production expression: `UPPER.EDF` under the size threshold stays in git, and
 * `X_MOTION.tsv` stays in git at ANY size because `exclude=*.tsv` matches it and
 * `include=*_motion.tsv` does not. Those files are added with `--force-large`;
 * everything else is added under the repository's own `annex.largefiles`, so an
 * override of the policy (an inherited `.gitattributes`) is still seen by the
 * not-annexed check rather than papered over. Re-running is a no-op for a file
 * already annexed and unmodified. See ADR 0031, amendment of 2026-10-07.
 */
export async function trackDataFiles(
  absolutePath: string,
  paths: string[],
  options: { annexJobs?: number; onInactivityWarning?: (idleMs: number) => void } = {},
): Promise<{ success: boolean; error?: string }> {
  const forced = paths.filter(isCaseVariantData);
  const regular = paths.filter((p) => !isCaseVariantData(p));
  const addOptions = {
    annexJobs: options.annexJobs ?? DEFAULT_UPLOAD_ANNEX_JOBS,
    ...(options.onInactivityWarning ? { onInactivityWarning: options.onInactivityWarning } : {}),
  };
  const added = await gitAnnexAdd(absolutePath, regular, {}, addOptions);
  if (!added.success || forced.length === 0) return added;
  // `{}` is gitAnnexAdd's chunking slot and the object after it its options. This call
  // must keep meaning "default chunking, --force-large" whatever shape that signature
  // takes; the test in test/upload-track-data.unit.test.ts that annexes a small
  // `UPPER.EDF` is what fails if it stops.
  return gitAnnexAdd(absolutePath, forced, {}, { forceLarge: true, ...addOptions });
}

/**
 * Data files from this run's add targets that git-annex did not annex, split by
 * whether that matters. The targets are data by NEMAR's annex policy
 * (`shouldAnnex`), so a file larger than the policy's size threshold that is
 * NOT annexed was routed into git by something overriding the policy (an
 * inherited `.gitattributes`, ADR 0060): it would be pushed to GitHub instead
 * of reaching S3, which is a hard failure. A file at or under the size threshold
 * does not block, because committing it to git is harmless, but it is not harmless
 * to say nothing: it is either in git or, when a `.gitignore` pattern matches it, in
 * no commit at all (see {@link SmallNotAnnexed}). The CLI folds case where
 * git-annex's globs do not, but `trackDataFiles` forces those case variants into the
 * annex, so what lands here is an override of the policy or an ignore pattern.
 * Pure; exported for unit tests.
 */
export function findDataFilesNotAnnexed<T extends { path: string; size: number; type?: string }>(
  addTargets: T[],
  annexedPaths: Set<string>,
): { blocking: T[]; small: T[] } {
  const missing = addTargets.filter(
    (f) => (f.type ?? "data") === "data" && !annexedPaths.has(f.path),
  );
  return {
    blocking: missing.filter((f) => f.size > ANNEX_SIZE_THRESHOLD_BYTES),
    small: missing.filter((f) => f.size <= ANNEX_SIZE_THRESHOLD_BYTES),
  };
}

/** "1 data file" / "165 data files". */
function countDataFiles(n: number): string {
  return `${n} data ${n === 1 ? "file" : "files"}`;
}

/** "was" / "were", by count. */
const wasWere = (n: number): string => (n === 1 ? "was" : "were");

/** Extra facts the success line can state; see {@link formatUploadSummary}. */
export interface UploadSummaryExtras {
  /**
   * Of the files sent as new, how many git-annex reported transferring; the others were
   * found at the remote already. Defaults to `confirmed`.
   */
  sent?: number;
  /** How much of git-annex's output for the files sent as new could be used; default `understood`. */
  output?: OutputState;
  /**
   * The size check's state (`SizeCheckSummary.state`). `fresh` means no listing was read in this
   * run, so the files already recorded are said to be recorded and not checked again, never to
   * be at the remote. Default `listed`.
   */
  sizeCheck?: SizeCheckSummary["state"];
}

/** Why a count git-annex printed cannot be trusted, in words. */
function whyUnknown(state: OutputState): string {
  return state === "partial"
    ? "git-annex gave no result for some of them"
    : "git-annex's output was not recognized";
}

/**
 * The success line of the S3 step, stated from the location log rather than from a count
 * of copy records: `total` annexed files are now recorded at the remote, of which
 * `attempted` were not recorded before this run and were copied, and `confirmed` of those
 * were reported as successful copies by git-annex. The rest, `total - attempted`, were
 * already recorded, and the listing the caller states beside this line (`formatSizeCheck`)
 * showed each of them at the size its key declares. When no listing was read because a fresh
 * size-check stamp covered the same files (`sizeCheck` is `fresh`, which only a run with nothing
 * to copy can be), they are said to be recorded at the remote and not checked again, with the
 * stamp's reason in the same sentence: this run has no evidence that they are there.
 *
 * It says what was done and no more. "Uploaded" is used only when git-annex reported
 * transferring every file it was given; a count git-annex could not give is said to be
 * unknown rather than rounded to the good case.
 * Pure; exported for unit tests.
 */
export function formatUploadSummary(
  total: number,
  attempted: number,
  confirmed: number,
  extras: UploadSummaryExtras = {},
): string {
  if (total === 0) return "No annexed data files, so nothing was copied to S3";
  const sent = extras.sent ?? confirmed;
  const copyOutput = extras.output ?? "understood";
  const recorded = Math.max(0, total - attempted);

  if (attempted === 0) {
    if (extras.sizeCheck === "fresh") {
      return total === 1
        ? `The 1 data file is recorded at the S3 remote and was not checked again, because it and its annex key passed the size check at this destination within the last ${SIZE_CHECK_VALID_TEXT}`
        : `All ${total} data files are recorded at the S3 remote and were not checked again, because these files and their annex keys passed the size check at this destination within the last ${SIZE_CHECK_VALID_TEXT}`;
    }
    return total === 1
      ? "The 1 data file is already at the S3 remote (nothing to copy)"
      : `All ${total} data files are already at the S3 remote (nothing to copy)`;
  }

  const parts: string[] = [];
  const files = countDataFiles(attempted);
  const hedge =
    copyOutput !== "understood"
      ? `${whyUnknown(copyOutput)}, so how many it transferred is unknown; the location log is what shows them recorded`
      : confirmed < attempted
        ? `git-annex confirmed ${confirmed} of ${attempted}; the rest are recorded in the location log`
        : confirmed > attempted
          ? `git-annex reported ${confirmed} successful copies for ${attempted} files`
          : sent < attempted
            ? `git-annex reported transferring ${sent}`
            : "";
  parts.push(
    hedge
      ? `${files} not yet recorded at the S3 remote ${wasWere(attempted)} copied (${hedge})`
      : `Uploaded ${files} to S3`,
  );
  if (recorded > 0) parts.push(`${recorded} ${wasWere(recorded)} already at the remote`);
  parts.push("all recorded at the remote");
  return parts.join("; ");
}

/** What the S3 step decided before copying, for the caller's progress line. */
export interface S3CopyPlan {
  /** Annexed data files in the dataset. */
  total: number;
  /** Of those, the ones the location log does not yet record at the remote. */
  pending: number;
  /** Bounded copy batches needed for those pending paths. */
  copyBatchCount: number;
  /**
   * The ones the log records at the remote after the listing was reconciled with it: the
   * listing showed each at the size its key declares (or a fresh size-check stamp covers them).
   * The remote is not asked about them one by one.
   */
  recorded: number;
  /** Objects in the listing the plan was made from, or null when a fresh stamp spared it. */
  listedObjects: number | null;
  /** Data files at or under the size threshold that the annex did not take; see {@link SmallNotAnnexed}. */
  smallNotAnnexed: SmallNotAnnexed;
  /** What the listing taken before the copy changed in the location log; see {@link LogReconcile}. */
  reconciled: LogReconcile;
  /**
   * Of the files `reconciled` withdrew, the ones whose content is not in this repository: they
   * cannot be sent again from here.
   */
  withdrawnNoContent: number;
}

/**
 * What a listing of the remote changed in the location log before the copy, counted in files:
 * records withdrawn because the listing showed the object at another size (`wrongSize`) or not at
 * all (`absent`), which the copy then sends again, and files the log did not record whose object
 * the listing showed at the size its key declares, recorded without sending (`registered`).
 */
export interface LogReconcile {
  wrongSize: number;
  absent: number;
  registered: number;
}

/**
 * What a run that did not end `ok` had changed in the location log, in files, for its words: a
 * record withdrawn is either sent again, not sent because its content is not here, or not sent
 * because the run stopped first; a record added from a listing was added without sending.
 */
export interface LogChanges {
  /** Records withdrawn because a listing showed the object at another size or not there. */
  withdrawn: number;
  /** Of those, the files git-annex reported sending again in this run. */
  sentAgain: number;
  /** Of those, the files whose content is not in this repository, so they could not be sent. */
  noContent: string[];
  /** False when it could not be read which withdrawn files have content here. */
  noContentKnown: boolean;
  /** Files recorded at the remote, without sending, from a listing that showed their declared size. */
  registered: number;
  /**
   * Files git-annex reported sending in this run, new ones and ones sent again alike: each is
   * recorded at the remote, and a run that stopped did not confirm its size.
   */
  sent: number;
  /**
   * Files this run's copy left recorded at the remote that were not recorded before it, as the
   * location log read after the copy showed them: a count kept apart from `sent`, which comes
   * from git-annex's own records.
   */
  copied: number;
  /**
   * False when git-annex's output for the copy could not be parsed, so which withdrawn files were
   * sent again is not known: `sentAgain` is then a floor, and nothing is said to be unsent.
   */
  sendsKnown: boolean;
  /**
   * Records this run wrote to the location log and could not read back: they may or may not have
   * taken. `noContent` names the files among the withdrawals whose content is not here.
   */
  unconfirmed: { withdrawals: number; registrations: number; noContent: string[] };
}

/**
 * Data files at or under the size threshold that git-annex did not annex, split by
 * where they ended up. A file over the threshold in this state blocks the upload; a
 * small one does not, because committing it to git is harmless, but the two groups
 * must not be described alike.
 */
export interface SmallNotAnnexed {
  /** Tracked by git: committed as ordinary files, so they travel with the metadata push. */
  inGit: string[];
  /**
   * Tracked by neither git nor the annex, most likely because a `.gitignore` pattern
   * matches them (git-annex skips an ignored file without a word, while the upload
   * plan, which walks the directory, still lists it). They are in no commit and not at
   * the remote: the published dataset will not have them.
   */
  leftOut: string[];
}

/**
 * Everything the S3 step concluded, as data; the caller prints it. `ok` carries
 * the annexed set so the save step does not walk the tree for it again.
 */
export type S3CopyOutcome =
  | {
      status: "ok";
      total: number;
      /** Copied as new: the files the location log did not record at the remote. */
      attempted: number;
      /** Of `attempted`, the ones git-annex reported as successful copies. */
      confirmed: number;
      /** Of `attempted`, the ones git-annex reported transferring rather than finding there. */
      sent: number;
      /** How much of git-annex's output for the new files could be used. */
      output: OutputState;
      /** What the comparison of every annexed key with one listing of the remote found. */
      sizeCheck: SizeCheckSummary;
      /** What the listings of this run changed in the location log, in files. */
      reconciled: LogReconcile;
      /**
       * Fingerprint of the target and the path/key set the size check covered, or null when
       * there is no target identity to bind a stamp to.
       */
      sizeCheckFingerprint: string | null;
      annexedPaths: Set<string>;
      smallNotAnnexed: SmallNotAnnexed;
    }
  | {
      /**
       * Files this run sent again that a complete listing taken afterwards still does not show
       * at the size their key declares: the once-per-run bound. Two verdicts, kept apart: an
       * object at another size, and no object at all. Nothing is sent a second time.
       */
      status: "size_check_failed";
      total: number;
      wrongSize: WrongSizeFile[];
      notAtRemote: Array<{ path: string; key: string }>;
      changes: LogChanges;
    }
  | { status: "unreadable"; error: string }
  | { status: "blocked"; blocking: Array<{ path: string; size: number }> }
  | { status: "copy_failed"; error: string; changes: LogChanges }
  | { status: "unverifiable"; error: string; changes: LogChanges }
  | {
      status: "incomplete";
      missing: string[];
      total: number;
      /** Of `missing`, the ones whose content is not in this repository. */
      notLocal: string[];
      /**
       * False when the walk that finds `notLocal` failed, so it holds only the files known
       * to have no content here (the ones whose record the listing withdrew) and may be short.
       */
      notLocalKnown: boolean;
      /**
       * Of `missing`, the ones the log recorded at the remote, which a complete listing did not
       * show at the size their key declares, and whose content is not here to send again: their
       * records were withdrawn. Never decided from a listing that could not be read in full.
       */
      lostAtRemote: string[];
      /** What this run changed in the location log; a withdrawn record stays withdrawn. */
      changes: LogChanges;
    };

/**
 * What is true of the location log after a run that could not verify: said in place of "nothing
 * was changed", which is false when the run copied files before the check.
 */
export const NOTHING_RETRACTED =
  "Nothing was retracted: the location log records what git-annex recorded, including any file this run copied.";

/**
 * True when a run withdrew or registered nothing in the location log. Files it sent are not
 * counted here; {@link changedLocationLog} counts them.
 */
function changedNothing(changes: LogChanges): boolean {
  return (
    changes.withdrawn === 0 &&
    changes.registered === 0 &&
    changes.unconfirmed.withdrawals === 0 &&
    changes.unconfirmed.registrations === 0
  );
}

/**
 * True when a run that stopped may have changed what the location log records at the remote: a
 * record withdrawn or registered, a file sent or newly recorded by the copy, or git-annex output
 * that does not say what was sent.
 * After such a run git must not be pushed on its own, because the git-annex branch would publish
 * records no size check confirmed.
 */
function changedLocationLog(changes: LogChanges): boolean {
  return !changedNothing(changes) || changes.sent > 0 || changes.copied > 0 || !changes.sendsKnown;
}

/**
 * What a run that did not end `ok` changed in the location log, one sentence each: the files
 * withdrawn and sent again, those withdrawn and not sent because their content is not here (with
 * the `git annex get` that fetches them; when `getHint` is false the caller prints its own line
 * saying they have no content here and how to fetch them, so this one says only that they were
 * not sent), those withdrawn and not yet sent, and those recorded from a listing without sending.
 * Empty when nothing changed. Pure; the upload and the push both print it.
 */
function describeLogChanges(
  changes: LogChanges,
  remote: string,
  options: { getHint?: boolean } = {},
): string[] {
  const files = (n: number) => (n === 1 ? "1 file" : `${n.toLocaleString()} files`);
  const lines: string[] = [];
  if (changes.sentAgain > 0) {
    lines.push(
      `${files(changes.sentAgain)} recorded at the remote at another size or not there ${wasWere(changes.sentAgain)} withdrawn from the location log and sent again in this run.`,
    );
  }
  const fetchCommand = (paths: string[]) => {
    const first = paths[0] as string;
    return paths.length === 1 && isPrintableInCommand(first)
      ? `git annex get -- ${shellQuote(first)}`
      : `git annex get --not --in ${remote}`;
  };
  const noContent = changes.noContent.length;
  if (noContent > 0) {
    const command = fetchCommand(changes.noContent);
    lines.push(
      options.getHint === false
        ? `${files(noContent)} withdrawn from the location log ${wasWere(noContent)} not sent.`
        : `${files(noContent)} withdrawn from the location log ${wasWere(noContent)} not sent, because ${noContent === 1 ? "its" : "their"} content is not in this repository: fetch ${noContent === 1 ? "it" : "them"} with \`${command}\`, then re-run.`,
    );
  }
  const unsent = changes.withdrawn - changes.sentAgain - noContent;
  if (unsent > 0 && !changes.sendsKnown) {
    lines.push(
      `Whether ${unsent === 1 ? "1 other file" : `${unsent.toLocaleString()} other files`} withdrawn from the location log ${wasWere(unsent)} sent again is not known: git-annex's output could not be read. Re-running sends any that was not.`,
    );
  } else if (unsent > 0) {
    lines.push(
      `${files(unsent)} withdrawn from the location log ${wasWere(unsent)} not sent before the run stopped; re-running sends ${unsent === 1 ? "it" : "them"}${changes.noContentKnown ? "" : `, and any whose content is not in this repository can be fetched with \`git annex get --not --in ${remote}\` first (which ones have none could not be read)`}.`,
    );
  }
  if (changes.registered > 0) {
    lines.push(
      `${files(changes.registered)} that the listing showed at ${changes.registered === 1 ? "its" : "their"} declared size ${wasWere(changes.registered)} recorded at the remote without sending.`,
    );
  }
  const { withdrawals, registrations } = changes.unconfirmed;
  if (withdrawals + registrations > 0) {
    const parts = [
      ...(withdrawals > 0
        ? [`${withdrawals.toLocaleString()} ${withdrawals === 1 ? "withdrawal" : "withdrawals"}`]
        : []),
      ...(registrations > 0
        ? [
            `${registrations.toLocaleString()} ${registrations === 1 ? "record" : "records"} of files the listing showed at their declared size`,
          ]
        : []),
    ];
    lines.push(
      `This run wrote ${parts.join(" and ")} to the location log and could not read ${withdrawals + registrations === 1 ? "it" : "them"} back, so whether ${withdrawals + registrations === 1 ? "it" : "they"} took is not known; re-running reads the log again.`,
    );
    const unconfirmedNoContent = changes.unconfirmed.noContent;
    if (unconfirmedNoContent.length > 0) {
      lines.push(
        `Of the files whose record may have been withdrawn, ${unconfirmedNoContent.length === 1 ? "1 has" : `${unconfirmedNoContent.length.toLocaleString()} have`} no content in this repository: fetch ${unconfirmedNoContent.length === 1 ? "it" : "them"} with \`${fetchCommand(unconfirmedNoContent)}\`, then re-run.`,
      );
    }
  }
  return lines;
}

/**
 * What is true of the location log after a run that could not verify: {@link NOTHING_RETRACTED}
 * when it changed nothing, and otherwise what it changed, then that the rest is git-annex's record.
 */
export function describeLogAfterUnverified(changes: LogChanges, remote: string): string {
  if (changedNothing(changes)) return NOTHING_RETRACTED;
  return [
    ...describeLogChanges(changes, remote),
    "Otherwise the location log records what git-annex recorded, including any file this run copied.",
  ].join(" ");
}

/**
 * What an incomplete run says of the files it calls lost at the remote (`lostAtRemote`): a
 * complete listing did not show them at the size their annex key declares. It says nothing of their
 * content: the line after it says they have no content in this repository and gives the command
 * to fetch it. Pure; exported for the push and for unit tests.
 */
export function describeLostAtRemote(lost: number, remote = "the S3 remote"): string {
  return `The listing of ${remote} does not show ${lost === 1 ? "1 of the missing files at the size its annex key declares" : `${lost.toLocaleString("en-US")} of the missing files at the size their annex keys declare`}.`;
}

/**
 * "1 of the missing files has", "At least 3 of the missing files have": the subject of the line
 * that says which missing files have no content in this repository.
 */
function missingWithoutContent(n: number, known: boolean): string {
  return `${known ? "" : "At least "}${n.toLocaleString("en-US")} of the missing files ${n === 1 ? "has" : "have"}`;
}

/**
 * The reconcile's part of a success line, or "" when it changed nothing. Pure; exported for the
 * push's line and for unit tests.
 */
export function formatReconcile(r: LogReconcile): string {
  const files = (n: number) => (n === 1 ? "1 file" : `${n.toLocaleString()} files`);
  const parts: string[] = [];
  if (r.wrongSize > 0) {
    parts.push(
      `${files(r.wrongSize)} at another size at the remote ${wasWere(r.wrongSize)} sent again`,
    );
  }
  if (r.absent > 0) {
    parts.push(
      `${files(r.absent)} recorded at the remote but not there ${wasWere(r.absent)} sent again`,
    );
  }
  if (r.registered > 0) {
    parts.push(
      `${files(r.registered)} already at the remote at the declared size ${wasWere(r.registered)} recorded without sending`,
    );
  }
  return parts.join("; ");
}

/** The size check of one run, for the success line and the stamp. */
export interface SizeCheckSummary {
  /** `listed`: the remote was listed in this run. `fresh`: a recent listing covered the same set. */
  state: "listed" | "fresh" | "nothing_annexed";
  /** Files whose object is at the remote at the size the key declares. */
  checked: number;
  /** Files whose key declares no size: listed at the remote, size not checkable. */
  unsized: number;
  /** Pages of the listing that were read. */
  pages: number;
  /** Annexed files the check covered: the count a stamp is bound to. */
  files: number;
}

/**
 * Why a listed object was not size-checked, for the success line of the upload and of the push.
 * Worded for every key the size rule reads no size from: one with no size field at all, and one
 * whose size field the rule does not read.
 */
export const UNSIZED_REASON = "the size check reads no size from the annex key";

/**
 * The size check's part of a success line: "" when nothing is annexed, and when a fresh stamp
 * spared the listing, because `formatUploadSummary` then says so in its own sentence. Pure.
 */
function formatSizeCheck(check: SizeCheckSummary): string {
  if (check.state === "nothing_annexed" || check.state === "fresh") return "";
  const files = (n: number) => (n === 1 ? "1 file" : `${n.toLocaleString()} files`);
  const unsized =
    check.unsized > 0 ? `, ${files(check.unsized)} could not be (${UNSIZED_REASON})` : "";
  return `${files(check.checked)} size-checked against a listing of the remote${unsized}`;
}

interface PendingCopyOutcome {
  success: boolean;
  error?: string;
  filesCopied: number;
  filesSent: number;
  /** Every path git-annex was asked to send, sent or not: what the once-per-run bound counts. */
  attemptedPaths: Set<string>;
  /** The paths git-annex reported transferring. */
  sentPaths: Set<string>;
  output: OutputState;
}

/**
 * The share of a lease after which a refused credential counts as the lease running out: a
 * refusal in its last tenth is a transfer that outlasted it, one earlier has another cause.
 */
export const LEASE_RAN_OUT_FRACTION = 0.9;

/**
 * Why a copy batch stopped after its credential was refused twice with
 * nothing delivered, naming the largest file in it, with its size when it is known (never a
 * made-up zero), and ending with git-annex's own error.
 *
 * git-annex reads the credential when a batch starts, so a file whose transfer outlasts one lease
 * cannot finish however often the lease is renewed. That diagnosis is given only when the refusal
 * came when the lease was running out (`LEASE_RAN_OUT_FRACTION`): an `InvalidAccessKeyId`, or an
 * `ExpiredToken` seconds into a lease of hours, is not a slow connection, and the message says
 * how far into the lease it came instead. A lease of unknown length, or one that had expired
 * before it arrived, says so.
 */
function fruitlessRenewalMessage(args: {
  /** What was refused, for the words: "copy". */
  operation: string;
  paths: readonly string[];
  sizeOf: (path: string) => number | undefined;
  session: UploadCredentialSession;
  rawError: string | undefined;
  nowMs?: number;
}): string {
  let largest: string | undefined;
  let largestSize: number | undefined;
  for (const path of args.paths) {
    const size = args.sizeOf(path);
    if (largest === undefined || (size !== undefined && (largestSize ?? -1) < size)) {
      largest = path;
      largestSize = size;
    }
  }
  const file =
    largest === undefined
      ? "unknown"
      : largestSize === undefined
        ? displayName(largest)
        : `${displayName(largest)} (${describeBytes(largestSize)})`;
  const largestIs = `The largest file still pending in this batch is ${file}`;

  const { leaseMs, leaseIssuedAtMs, datasetId } = args.session;
  const elapsedMs = (args.nowMs ?? Date.now()) - (leaseIssuedAtMs ?? Number.NaN);
  let lines: string[];
  if (leaseMs === undefined || !Number.isFinite(elapsedMs)) {
    lines = [
      `The upload credential was refused during the ${args.operation} twice in a row with no file delivered.`,
      `${largestIs}, and the credential lease is of unknown length, because the credentials response stated no expiration.`,
    ];
  } else if (leaseMs <= 0) {
    lines = [
      `The upload credential was refused during the ${args.operation} twice in a row with no file delivered, and ${EXPIRED_ON_ARRIVAL}.`,
      `${largestIs}.`,
    ];
  } else if (elapsedMs >= leaseMs * LEASE_RAN_OUT_FRACTION) {
    lines = [
      `The upload credential expired during the ${args.operation} twice in a row with no file delivered.`,
      `${largestIs}, and each credential lease is ${describeLeaseLength(leaseMs)} long.`,
      "One file has to finish within one lease, so the connection is too slow for this file or the transfer is stalling.",
    ];
  } else {
    lines = [
      `The upload credential was refused ${describeLeaseLength(elapsedMs)} into a ${describeLeaseLength(leaseMs)} lease during the ${args.operation}, twice in a row with no file delivered, so the lease running out does not explain it; if this computer's clock is off, the lease may have run out after all, so check the system time.`,
      `${largestIs}.`,
    ];
  }
  lines.push(
    "Re-running the command is safe and sends only what is missing.",
    `If this happens again, write to support@nemar.org ${datasetId ? `about ${datasetId}` : "with the dataset id"}.`,
  );
  // git-annex's error in full, on one line, so the message stays one paragraph.
  const raw = args.rawError
    ?.split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("; ")
    .replace(/:; /g, ": ");
  if (raw) lines.push(`(git-annex: ${raw})`);
  return lines.join(" ");
}

interface UploadCredentialSession {
  credentials: S3Credentials | undefined;
  lease: CredentialLease | undefined;
  /** When the current lease arrived, by this computer's clock, for the words of a failure. */
  leaseIssuedAtMs?: number;
  /**
   * How long the current lease ran from when it arrived; undefined when the response stated no
   * expiration, and zero or less when it had already expired by this computer's clock.
   */
  leaseMs?: number;
  /** Named in the words of a failure. */
  datasetId?: string;
  renewLease: (() => Promise<CredentialLease>) | undefined;
  refreshes: number;
  longestBatchMs: number;
  onCredentialsRenewed: ((count: number, reason: string) => void) | undefined;
  /** Told before each wait between renewal tries, so a long wait is not silent. */
  onRenewRetry?: RenewRetryHandler;
}

/** Record the lease that just arrived on the session, with when it arrived and how long it runs. */
function noteLease(session: UploadCredentialSession, lease: CredentialLease): void {
  const now = Date.now();
  session.lease = lease;
  session.leaseIssuedAtMs = now;
  session.leaseMs = lease.stated === false ? undefined : lease.expiresAtMs - now;
}

function currentUploadCredentials(session: UploadCredentialSession): S3Credentials | undefined {
  return session.lease?.credentials ?? session.credentials;
}

function uploadCredentialsNeedRefresh(session: UploadCredentialSession): boolean {
  return Boolean(
    session.lease &&
      session.renewLease &&
      session.lease.expiresAtMs - Date.now() < DEFAULT_REFRESH_MARGIN_MS + session.longestBatchMs,
  );
}

function recordUploadBatchDuration(session: UploadCredentialSession, durationMs: number): void {
  session.longestBatchMs = Math.max(session.longestBatchMs, durationMs);
}

async function renewUploadCredentials(
  session: UploadCredentialSession,
  reason: string,
  operation: string,
): Promise<string | null> {
  if (!session.renewLease) return "Upload credentials cannot be renewed in this remote";
  if (session.refreshes >= DEFAULT_MAX_REFRESHES) {
    return `Upload credentials were renewed ${session.refreshes} times and the ${operation} is still not done; re-run the command to continue`;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      noteLease(session, await session.renewLease());
      break;
    } catch (error) {
      if (attempt >= RENEW_ATTEMPTS || !isTransientRenewError(error)) {
        const tries = attempt > 1 ? ` after ${attempt} tries` : "";
        return `Could not renew upload credentials (${reason})${tries}: ${errorDetail(error)}`;
      }
      const delayMs = renewRetryDelayMs(attempt);
      session.onRenewRetry?.(attempt, delayMs, error);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  session.refreshes++;
  session.onCredentialsRenewed?.(session.refreshes, reason);
  return null;
}

function worseOutputState(a: OutputState, b: OutputState): OutputState {
  return a === "unrecognized" || b === "unrecognized"
    ? "unrecognized"
    : a === "partial" || b === "partial"
      ? "partial"
      : "understood";
}

/**
 * Copy pending paths in bounded batches, always with `--fast`: a pending key may have an object
 * of the wrong size under its name (a record this run withdrew, or an earlier run that was
 * interrupted after sending), and without `--fast` git-annex would find that object with a HEAD,
 * record it present and send nothing (#1934). After every attempt, the location log is the
 * authority for what remains: JSON record counts never reset the fruitless-retry limit or claim
 * durable progress.
 */
async function copyPendingInBatches(args: {
  absolutePath: string;
  remote: string;
  batches: string[][];
  /** Sizes for the words of a failure: the inventory's, else the annex key's. */
  sizeOf: (path: string) => number | undefined;
  jobs: number;
  credentialSession: UploadCredentialSession;
}): Promise<PendingCopyOutcome> {
  let filesCopied = 0;
  let filesSent = 0;
  const sentPaths = new Set<string>();
  const attemptedPaths = new Set<string>();
  let output: OutputState = "understood";
  const fail = (error: string): PendingCopyOutcome => ({
    success: false,
    error,
    filesCopied,
    filesSent,
    attemptedPaths,
    sentPaths,
    output,
  });

  for (const batch of args.batches) {
    let noProgressExpiredAttempts = 0;
    let useJustRenewedLease = false;
    for (;;) {
      let pendingBefore: Set<string>;
      try {
        pendingBefore = await listAnnexedPathsNotAt(args.absolutePath, args.remote, batch);
      } catch (error) {
        return fail(`Could not read the annex location log before copying: ${errorDetail(error)}`);
      }
      const toCopy = batch.filter((path) => pendingBefore.has(path));
      if (toCopy.length === 0) break;

      if (useJustRenewedLease) {
        // A retry must first try the lease just obtained for the expired-token error.
        // This also avoids burning another API lease when the issued duration is shorter
        // than the proactive refresh margin (as in the 15-minute integration case).
        useJustRenewedLease = false;
      } else if (uploadCredentialsNeedRefresh(args.credentialSession)) {
        const renewalError = await renewUploadCredentials(
          args.credentialSession,
          "close to expiry",
          "copy",
        );
        if (renewalError) return fail(renewalError);
      }

      const started = Date.now();
      for (const path of toCopy) attemptedPaths.add(path);
      const copied = await copyPathsToAnnexRemote(
        args.absolutePath,
        args.remote,
        toCopy,
        args.jobs,
        currentUploadCredentials(args.credentialSession),
        { fast: true },
      );
      recordUploadBatchDuration(args.credentialSession, Date.now() - started);
      // Keep unique positive send records for reporting even if the location log
      // has not caught up yet; only that log determines durable retry progress. Merged before
      // the log is read again, so a run that cannot read it still reports what it sent.
      for (const path of copied.sentPaths) sentPaths.add(path);
      filesSent = sentPaths.size;
      output = worseOutputState(output, copied.output);

      let pendingAfter: Set<string>;
      try {
        pendingAfter = await listAnnexedPathsNotAt(args.absolutePath, args.remote, batch);
      } catch (error) {
        return fail(`Could not read the annex location log after copying: ${errorDetail(error)}`);
      }
      const remaining = toCopy.filter((path) => pendingAfter.has(path));
      const delivered = toCopy.length - remaining.length;
      filesCopied += delivered;

      // The location log wins over process status: git-annex can report an
      // expired sibling after other paths in the same batch were already sent.
      if (remaining.length === 0) break;
      if (copied.success) {
        // A clean git-annex exit can omit a path whose content is not in this
        // repository. Preserve the final location-log diagnosis below instead
        // of turning that condition into a generic copy error.
        break;
      }
      if (!isExpiredCredentialError(copied.error)) {
        return fail(copied.error ?? "Failed to copy pending files to the remote");
      }
      if (!args.credentialSession.lease || !args.credentialSession.renewLease) {
        return fail(copied.error ?? "Expired upload credentials cannot be renewed in this remote");
      }

      noProgressExpiredAttempts = delivered > 0 ? 0 : noProgressExpiredAttempts + 1;
      if (noProgressExpiredAttempts >= MAX_FRUITLESS_REFRESHES) {
        return fail(
          fruitlessRenewalMessage({
            operation: "copy",
            paths: remaining,
            sizeOf: args.sizeOf,
            session: args.credentialSession,
            rawError: copied.error,
          }),
        );
      }
      const renewalError = await renewUploadCredentials(
        args.credentialSession,
        "expired during copy",
        "copy",
      );
      if (renewalError) return fail(renewalError);
      useJustRenewedLease = true;
    }
  }

  return { success: true, filesCopied, filesSent, attemptedPaths, sentPaths, output };
}

/**
 * The decisions of upload step 9, in order, against git-annex's own records:
 *
 *  1. Read what is annexed, what the location log does not yet record at `remote`, and every
 *     annexed file's key. On a resume the second set is the remainder; on a fresh upload it is
 *     every annexed data file.
 *  2. Refuse, BEFORE anything is written or sent, a data file over the size threshold that
 *     git-annex did not annex. It would be committed to git and never reach S3, and nothing
 *     below can see it: it looks only at annexed files.
 *  3. List the remote once (`inventory`) and reconcile the location log with the listing, by the
 *     one size rule (`isKeyPresentAtDeclaredSize`). The listing is the only judge of what the
 *     remote holds, for every annexed key whether or not its content is here: git-annex's own
 *     presence check is one HEAD per key, accepts any 200, so an object shorter or longer than its
 *     key passes it (#1934), and a HEAD of a missing key answers 403 to a credential that may list
 *     only the dataset's prefix (#941). So nothing here sends a HEAD or runs `fsck` against it:
 *     a. a key the log records at the remote that the listing shows at another size or not at
 *        all is withdrawn from the log (`batchSetKeysAbsent`), whether or not its content is
 *        here: the record is untrue either way;
 *     b. a key the log does not record that the listing shows at the size its key declares is
 *        recorded (`batchSetKeysPresent`) and not sent. A key that declares no size is never
 *        recorded from a listing, and is never withdrawn for anything but absence.
 *     A listing that could not be read in full writes nothing and ends `unverifiable`: an
 *     unread listing never withdraws and never records. Neither does a listing that would
 *     withdraw every one of two or more recorded keys at once (what a listing of the wrong
 *     bucket or prefix looks like) when the content of any of them is not here to send again. Only a fresh size-check stamp for the same files, keys
 *     and destination, on a run with nothing pending, spares this listing.
 *  4. Copy exactly the pending paths, always with `--fast`, so an object of the wrong size under
 *     a pending key's name is replaced and not found and recorded again. A key withdrawn in 3a
 *     whose content is not here cannot be sent: the run ends `incomplete`, names it as not shown
 *     by the listing (`lostAtRemote`), and the record stays withdrawn.
 *  5. Require EVERY annexed file to be recorded at the remote, not only this run's targets.
 *  6. If anything was sent, list the remote again and decide by the size rule. A key this run
 *     sent that is still at another size or not there ends the run `size_check_failed`: it is
 *     sent once per run, never again in the same run. A key that was not sent and is now wrong
 *     goes back to 3 for its one send. A run that sent nothing takes its verdict from the
 *     listing of step 3, which no byte of this run followed.
 *
 * Nothing here pushes git: the withdrawn and the new records stay in the local git-annex branch
 * until the caller pushes it, after this returns. A run killed between 3a and 4 leaves the log
 * saying "not at the remote", which is true, and the next run copies with `--fast`.
 *
 * The caller owns the spinner, the credentials and the words; `onPlan` fires once, after step 3
 * and before the copy, so the progress line can say how much is left.
 */
export async function copyAnnexedToRemote(args: {
  absolutePath: string;
  remote: string;
  addTargets: Array<{ path: string; size: number; type?: string }>;
  /** Sizes for the complete current data-file inventory, including resumed paths. */
  dataFiles: Array<{ path: string; size: number }>;
  jobs: number;
  credentials?: S3Credentials;
  lease?: CredentialLease;
  renewLease?: () => Promise<CredentialLease>;
  /** Smaller batch cap used by the real-API integration test. */
  batchMaxFiles?: number;
  /** Smaller byte cap used by the real-API integration test. */
  batchMaxBytes?: number;
  onCredentialsRenewed?: (count: number, reason: string) => void;
  onRenewRetry?: RenewRetryHandler;
  /** Named in the words of a failure, when the caller knows it. */
  datasetId?: string;
  /** Effective destination identity; absent for direct callers disables stamp reuse. */
  remoteIdentity?: string;
  /**
   * How the remote's content is listed for the size check. Required: every way of opening a
   * remote decides how its content is listed, and there is no run without the check.
   */
  inventory: ListInventory;
  /**
   * Why the place `inventory` lists may not be where `remote` stores its objects, or null when it
   * is; asked before every listing. Every caller whose remote and listing are configured apart (an
   * S3 remote's `remote.log` against the backend's bucket and prefix) passes it: a log reconciled
   * with a listing of another place records keys that were never sent there, or withdraws true
   * records. A remote whose inventory reads its own configured store (a test's directory remote)
   * has nothing to compare.
   */
  checkPlace: () => Promise<string | null>;
  /**
   * Whether a recent size check covers this count and target/path/key fingerprint (see
   * `isSizeCheckFresh`), so the remote is not listed again.
   */
  skipSizeCheck?: (count: number, fingerprint: string) => boolean;
  /**
   * Told BEFORE the first write to the location log (a record withdrawn or added from a listing)
   * and BEFORE anything that can send bytes to the remote (the copy of the pending files); it may
   * be told more than once. The caller that keeps a size-check stamp drops it here, so a run killed after a
   * withdrawal or after sending cannot leave a stamp that predates what it changed.
   */
  onMaySend?: () => void | Promise<void>;
  /** Told when the remote's listing starts (`page` 0) and after each page read. */
  onListing?: (files: number, page: number) => void;
  onPlan?: (plan: S3CopyPlan) => void | Promise<void>;
}): Promise<S3CopyOutcome> {
  const { absolutePath, remote, addTargets } = args;

  let annexedBefore: Set<string>;
  let pending: string[];
  try {
    annexedBefore = await listAnnexedPaths(absolutePath);
    pending = [...(await listAnnexedPathsNotAt(absolutePath, remote))].sort();
  } catch (listError) {
    return { status: "unreadable", error: errorDetail(listError) };
  }

  const notAnnexed = findDataFilesNotAnnexed(addTargets, annexedBefore);
  if (notAnnexed.blocking.length > 0) {
    return {
      status: "blocked",
      blocking: notAnnexed.blocking.map((f) => ({ path: f.path, size: f.size })),
    };
  }
  const smallNotAnnexed: SmallNotAnnexed = { inGit: [], leftOut: [] };
  if (notAnnexed.small.length > 0) {
    let tracked: Set<string>;
    try {
      tracked = await listTrackedPaths(absolutePath);
    } catch (listError) {
      return { status: "unreadable", error: errorDetail(listError) };
    }
    for (const file of notAnnexed.small) {
      (tracked.has(file.path) ? smallNotAnnexed.inGit : smallNotAnnexed.leftOut).push(file.path);
    }
    smallNotAnnexed.inGit.sort();
    smallNotAnnexed.leftOut.sort();
  }

  const credentialSession: UploadCredentialSession = {
    credentials: args.credentials,
    lease: undefined,
    ...(args.datasetId ? { datasetId: args.datasetId } : {}),
    renewLease: args.renewLease,
    refreshes: 0,
    longestBatchMs: 0,
    onCredentialsRenewed: args.onCredentialsRenewed,
    onRenewRetry: args.onRenewRetry,
  };
  // The first lease arrived before this step, so measuring it here undercounts its length. That
  // never reaches a message: a failure needs two refused attempts, and a renewal comes between.
  if (args.lease) noteLease(credentialSession, args.lease);

  // What this run changed in the location log, and what it sent, for the words of any outcome.
  const reconciled: LogReconcile = { wrongSize: 0, absent: 0, registered: 0 };
  const withdrawn = new Set<string>();
  // The key of each withdrawn path, as the reconcile saw it.
  const withdrawnKeys = new Map<string, string>();
  const withdrawnNoContent = new Set<string>();
  let noContentKnown = true;
  // Keys git-annex reported transferring: a withdrawn file whose key went out under any path was
  // sent again.
  const sentOutKeys = new Set<string>();
  // Files the copy left recorded at the remote, by the log read after each batch.
  let copiedByRun = 0;
  let sendsKnown = true;
  const unconfirmed: LogChanges["unconfirmed"] = {
    withdrawals: 0,
    registrations: 0,
    noContent: [],
  };
  const changes = (): LogChanges => ({
    withdrawn: withdrawn.size,
    sentAgain: [...withdrawn].filter((path) => sentOutKeys.has(withdrawnKeys.get(path) ?? ""))
      .length,
    noContent: [...withdrawnNoContent].sort(),
    noContentKnown,
    registered: reconciled.registered,
    sent: sentOutKeys.size,
    copied: copiedByRun,
    sendsKnown,
    unconfirmed: { ...unconfirmed, noContent: [...unconfirmed.noContent].sort() },
  });
  const unverifiable = (error: string): S3CopyOutcome => ({
    status: "unverifiable",
    error,
    changes: changes(),
  });
  const copyFailed = (error: string): S3CopyOutcome => ({
    status: "copy_failed",
    error,
    changes: changes(),
  });

  // The keys are read whenever a listing is to be judged (a file can have been annexed since the
  // plan), and a key that cannot be read is not a file that passed.
  const readKeys = async (): Promise<
    { keys: Map<string, string> } | { outcome: S3CopyOutcome }
  > => {
    let keys: Map<string, string>;
    try {
      keys = await listAnnexedKeys(absolutePath);
    } catch (keyError) {
      return {
        outcome: unverifiable(
          `the annex keys could not be read, so no object's size was checked (${errorDetail(keyError)})`,
        ),
      };
    }
    const keyless = [...annexedBefore].find((path) => !keys.has(path));
    if (keyless !== undefined) {
      return {
        outcome: unverifiable(
          `no annex key could be read for ${displayName(keyless)}, so its size at the remote was not checked`,
        ),
      };
    }
    return { keys };
  };

  // One listing, with the lease current at the time; credentials refused as expired are renewed
  // once and the listing asked again. Anything but a complete listing is an error, never a map.
  const listRemote = async (
    files: number,
  ): Promise<Extract<RemoteInventory, { status: "listed" }> | { error: string }> => {
    const misplaced = await args.checkPlace();
    if (misplaced) {
      return {
        error: `${misplaced}: the location log of one place is not reconciled with a listing of another, so nothing was listed, recorded or withdrawn`,
      };
    }
    const onPage = (page: number) => args.onListing?.(files, page);
    args.onListing?.(files, 0);
    let inventory = await args.inventory(currentUploadCredentials(credentialSession), onPage);
    if (inventory.status === "unavailable" && inventory.expired) {
      const renewalError = await renewUploadCredentials(
        credentialSession,
        "expired before the size check",
        "size check",
      );
      if (renewalError) return { error: renewalError };
      inventory = await args.inventory(currentUploadCredentials(credentialSession), onPage);
    }
    if (inventory.status === "unavailable") {
      return {
        error: `the listing of the remote could not be read in full, so no object's size was checked (${inventory.reason})`,
      };
    }
    return inventory;
  };

  /**
   * Steps 3a and 3b against one complete listing's verdicts, then the log read back. Returns the
   * paths still pending, or the outcome that ends the run. Every write is confirmed from the log
   * itself, never from an exit code.
   */
  const reconcileLog = async (
    keys: Map<string, string>,
    found: SizeCheck,
  ): Promise<{ pending: string[] } | { outcome: S3CopyOutcome }> => {
    let notAt: Set<string>;
    try {
      notAt = await listAnnexedPathsNotAt(absolutePath, remote);
    } catch (listError) {
      // A later round follows writes of an earlier one, so this says what the run changed.
      return {
        outcome: unverifiable(`the location log could not be read (${errorDetail(listError)})`),
      };
    }
    const verdict = new Map<string, "wrongSize" | "absent">();
    for (const file of found.wrongSize) verdict.set(file.path, "wrongSize");
    for (const file of found.notAtRemote) verdict.set(file.path, "absent");

    const recordedKeys = new Set<string>();
    const withdraw = new Map<string, Array<{ path: string; why: "wrongSize" | "absent" }>>();
    const register = new Map<string, string[]>();
    for (const [path, key] of keys) {
      const why = verdict.get(path);
      if (!notAt.has(path)) {
        recordedKeys.add(key);
        if (why) withdraw.set(key, [...(withdraw.get(key) ?? []), { path, why }]);
      } else if (!why && annexKeyDeclaredSize(key) !== null) {
        // Listed at the size its key declares. A key that declares no size passes the size rule
        // on presence alone, so it is sent rather than recorded from a listing.
        register.set(key, [...(register.get(key) ?? []), path]);
      }
    }
    if (withdraw.size === 0 && register.size === 0) {
      return { pending: [...notAt].sort() };
    }

    // Which files about to be withdrawn have no content here: they cannot be sent again, and the
    // person is told how to fetch them. A question git-annex cannot answer counts as "not here".
    let notHere: Set<string> | null = null;
    if (withdraw.size > 0) {
      try {
        notHere = await listAnnexedPathsNotAt(absolutePath, "here");
      } catch {
        notHere = null;
      }
    }
    const noteWithdrawn = (path: string, why: "wrongSize" | "absent", key: string) => {
      withdrawn.add(path);
      withdrawnKeys.set(path, key);
      reconciled[why] += 1;
      if (notHere === null) noContentKnown = false;
      else if (notHere.has(path)) withdrawnNoContent.add(path);
    };
    // Writes whose result cannot be read back, and the files among the withdrawals with no
    // content here (every one of them when that could not be read either).
    const noteUnconfirmed = (withdrawals: number, registrations: number) => {
      unconfirmed.withdrawals += withdrawals;
      unconfirmed.registrations += registrations;
      if (withdrawals === 0) return;
      for (const files of withdraw.values()) {
        for (const { path } of files) {
          if (notHere === null || notHere.has(path)) unconfirmed.noContent.push(path);
        }
      }
    };

    // A listing that would withdraw every record at once looks the same whether the remote lost
    // everything or the listing is of the wrong place (another bucket, environment or prefix).
    // When this repository holds the content of every one of those keys, the same run sends them
    // all again and the listing after the copy proves it, so the withdrawal heals itself. When it
    // does not, a withdrawal on a wrong listing could not be undone by this run: nothing is
    // written. A content question git-annex cannot answer counts as "not here".
    if (withdraw.size > 1 && withdraw.size === recordedKeys.size) {
      const keysNotHere = [...withdraw.values()].filter(
        (files) => notHere === null || files.some((f) => notHere?.has(f.path)),
      ).length;
      if (keysNotHere > 0) {
        const allAbsent = [...withdraw.values()].every((files) =>
          files.every((f) => f.why === "absent"),
        );
        const n = recordedKeys.size.toLocaleString();
        const why =
          notHere === null
            ? "whether their content is in this repository could not be read"
            : `${keysNotHere.toLocaleString()} of them ${keysNotHere === 1 ? "has" : "have"} no content in this repository to send again`;
        return {
          outcome: unverifiable(
            `the listing of the remote shows none of the ${n} files the location log records there${allAbsent ? "" : " at the size its annex key declares"}, and ${why}; no record is withdrawn on the word of one such listing, so this run changed nothing`,
          ),
        };
      }
    }

    const uuid = await getRemoteUuid(absolutePath, remote);
    if (!uuid) {
      return {
        outcome: unverifiable(
          `the uuid of ${remote} could not be read, so the location log was not reconciled with the listing`,
        ),
      };
    }
    // On disk before the log changes: a run killed after the withdrawal and before the copy must
    // not leave a stamp that says the remote was checked.
    await args.onMaySend?.();
    if (withdraw.size > 0) {
      const result = await batchSetKeysAbsent(absolutePath, [...withdraw.keys()], uuid);
      if (result.failed > 0) {
        // The others did go: the log is read for which, so the words can say so.
        try {
          const now = await listAnnexedPathsNotAt(absolutePath, remote);
          for (const [key, files] of withdraw) {
            for (const { path, why } of files) if (now.has(path)) noteWithdrawn(path, why, key);
          }
        } catch {
          // Which went cannot be read back: said as such, with the fetch command for any
          // whose content is not here.
          noteUnconfirmed(withdraw.size - result.failed, 0);
        }
        const others = withdraw.size - result.failed;
        return {
          outcome: copyFailed(
            `${result.failed} of ${withdraw.size} records of objects at another size or not at the remote could not be withdrawn from the location log (the log still records ${result.missing[0] ?? "them"}); ${others === 0 ? "no other record was" : `the other ${others} ${others === 1 ? "was" : "were"}`} withdrawn, and nothing was sent again`,
          ),
        };
      }
    }
    if (register.size > 0) {
      // A key whose record does not take stays pending and is sent with `--fast`, which is
      // correct either way; the log read below is what counts.
      await batchSetKeysPresent(absolutePath, [...register.keys()], uuid);
    }

    let after: Set<string>;
    try {
      after = await listAnnexedPathsNotAt(absolutePath, remote);
    } catch (listError) {
      // The writes were made and cannot be read back: never "nothing changed".
      noteUnconfirmed(withdraw.size, register.size);
      return {
        outcome: unverifiable(
          `the location log could not be read after it was reconciled with the listing (${errorDetail(listError)})`,
        ),
      };
    }
    for (const [key, files] of withdraw) {
      for (const { path, why } of files) {
        if (!after.has(path)) {
          return {
            outcome: copyFailed(
              `the location log still records ${displayName(path)} at the remote after its record was withdrawn, so it was not sent again`,
            ),
          };
        }
        noteWithdrawn(path, why, key);
      }
    }
    for (const paths of register.values()) {
      for (const path of paths) if (!after.has(path)) reconciled.registered += 1;
    }
    return { pending: [...after].sort() };
  };

  const start = await readKeys();
  if ("outcome" in start) return start.outcome;
  let keysNow = start.keys;
  const fingerprintKeys = (keys: Map<string, string>): string | null =>
    args.remoteIdentity ? fingerprintAnnexedFiles(keys, args.remoteIdentity) : null;
  // THE STAMP RULE, which every path to `ok` holds: the verdict comes from a complete listing
  // taken after the last byte this run sent, or this run sent nothing and the stamp is fresh for
  // the same fingerprint and destination. A stamp says what a listing showed THEN; a file that
  // is pending now is what it did not see.
  const startFingerprint = fingerprintKeys(keysNow);
  const stampFresh =
    keysNow.size > 0 &&
    pending.length === 0 &&
    startFingerprint !== null &&
    args.skipSizeCheck?.(keysNow.size, startFingerprint) === true;

  let listing: Extract<RemoteInventory, { status: "listed" }> | null = null;
  if (keysNow.size > 0 && !stampFresh) {
    const first = await listRemote(keysNow.size);
    if ("error" in first) return unverifiable(first.error);
    listing = first;
  }

  // Keys this run asked git-annex to send: the once-per-run bound. A path is bound to the key it
  // had when the round began, which is the key the copy was given; only a path that had none then
  // (annexed while the run went on) is bound to the key read after the copy. A path annexed late
  // AND changed during the copy is bound to its newer key, which may never have been sent: that
  // can only make the run fail as sent-and-still-wrong, never pass.
  const sentKeys = new Set<string>();
  const keyOf = (path: string, after: ReadonlyMap<string, string>) =>
    keysNow.get(path) ?? after.get(path);
  const noteSent = (paths: Iterable<string>, after: ReadonlyMap<string, string>) => {
    for (const path of paths) {
      const key = keyOf(path, after);
      if (key !== undefined) sentKeys.add(key);
    }
  };
  const noteSentOut = (paths: Iterable<string>, after: ReadonlyMap<string, string>) => {
    for (const path of paths) {
      const key = keyOf(path, after);
      if (key !== undefined) sentOutKeys.add(key);
    }
  };
  const inventorySizes = new Map(args.dataFiles.map((file) => [file.path, file.size]));
  // A size for the words of a failure: the inventory's, else what the annex key declares (a path
  // annexed by an earlier run can be missing from today's inventory), as a push sizes every file.
  const sizeFrom =
    (keys: ReadonlyMap<string, string>) =>
    (path: string): number | undefined => {
      const key = keys.get(path);
      return inventorySizes.get(path) ?? (key ? (annexKeyFieldSize(key) ?? undefined) : undefined);
    };
  let attempted = 0;
  let confirmed = 0;
  let sent = 0;
  let output: OutputState = "understood";
  let sizeCheck: SizeCheckSummary;

  for (let round = 1; ; round++) {
    let found: SizeCheck | null = null;
    if (listing !== null) {
      found = checkSizes(keysNow, listing.sizes);
      // Once per run: a key this run sent is never sent again in it, whatever the listing says.
      const stillWrong = found.wrongSize.filter((file) => sentKeys.has(file.key));
      const stillAbsent = found.notAtRemote.filter((file) => sentKeys.has(file.key));
      if (stillWrong.length > 0 || stillAbsent.length > 0) {
        return {
          status: "size_check_failed",
          total: keysNow.size,
          wrongSize: stillWrong,
          notAtRemote: stillAbsent,
          changes: changes(),
        };
      }
      if (round > 1 && found.wrongSize.length === 0 && found.notAtRemote.length === 0) {
        sizeCheck = {
          state: "listed",
          checked: found.checked,
          unsized: found.unsized,
          pages: listing.pages,
          files: keysNow.size,
        };
        break;
      }
      const reconciledNow = await reconcileLog(keysNow, found);
      if ("outcome" in reconciledNow) return reconciledNow.outcome;
      pending = reconciledNow.pending;
    } else if (round > 1) {
      // Unreachable: every round after the first starts from a listing.
      return unverifiable("the remote was not listed after this run sent files");
    }

    // Pending paths come from the annex location log, not just this run's add targets. Use the
    // complete current inventory so resumed paths keep their real sizes and the byte bound still
    // applies. Only a path missing from the inventory has an unknown size and is copied alone
    // (ADR 0094); sizing from addTargets instead would isolate every resumed file, which starts
    // one git-annex process per file.
    const copyBatches = planCopyBatches(pending, inventorySizes, {
      maxFiles: args.batchMaxFiles,
      maxBytes: args.batchMaxBytes,
    });
    if (round === 1) {
      const pendingSet = new Set(pending);
      await args.onPlan?.({
        total: annexedBefore.size,
        pending: pending.length,
        copyBatchCount: copyBatches.length,
        recorded: [...annexedBefore].filter((p) => !pendingSet.has(p)).length,
        listedObjects: listing === null ? null : listing.sizes.size,
        smallNotAnnexed,
        reconciled: { ...reconciled },
        withdrawnNoContent: withdrawnNoContent.size,
      });
    }
    if (pending.length > 0) await args.onMaySend?.();

    const copy = await copyPendingInBatches({
      absolutePath,
      remote,
      batches: copyBatches,
      sizeOf: sizeFrom(keysNow),
      jobs: args.jobs,
      credentialSession,
    });
    // Unparsed output says nothing about which files went. A missing record ("partial") is a path
    // git-annex skipped, which it did not send (a path with no content here).
    if (copy.output === "unrecognized") sendsKnown = false;
    // Noted before the keys are read again, so a run that cannot read them still counts its sends.
    noteSentOut(copy.sentPaths, keysNow);
    copiedByRun += copy.filesCopied;
    if (!copy.success) return copyFailed(copy.error ?? "Failed to copy to remote");
    const keysAfterCopy = await readKeys();
    if ("outcome" in keysAfterCopy) return keysAfterCopy.outcome;
    noteSent(copy.attemptedPaths, keysAfterCopy.keys);
    noteSentOut(copy.sentPaths, keysAfterCopy.keys);
    attempted += pending.length;
    confirmed += copy.filesCopied;
    sent += copy.filesSent;
    output = worseOutputState(output, copy.output);

    let missing: string[];
    try {
      missing = [...(await listAnnexedPathsNotAt(absolutePath, remote))].sort();
    } catch (verifyError) {
      return unverifiable(errorDetail(verifyError));
    }
    if (missing.length > 0) {
      // A file annexed since the plan counts toward the total as well as the missing.
      const total = annexedBefore.size + missing.filter((p) => !annexedBefore.has(p)).length;
      // `copy` skips, silently and with exit 0, a path whose content is not in this
      // repository (dropped, or never fetched). Re-running cannot fix that, so say which.
      let notLocal: string[] = [];
      let notLocalKnown = true;
      try {
        const absent = await listAnnexedPathsNotAt(absolutePath, "here");
        notLocal = missing.filter((p) => absent.has(p));
      } catch {
        // The hint is a courtesy, but it must not point the wrong way: a file whose record the
        // listing withdrew is known to have no content here. The rest are not known.
        notLocalKnown = false;
        notLocal = missing.filter((p) => withdrawnNoContent.has(p));
      }
      return {
        status: "incomplete",
        missing,
        total,
        notLocal,
        notLocalKnown,
        lostAtRemote: missing.filter((p) => withdrawnNoContent.has(p)),
        changes: changes(),
      };
    }

    // The keys as they are now: a file can have been annexed, or taken out of the index, since
    // they were read, and a key that cannot be read is not a file that passed.
    const again = await readKeys();
    if ("outcome" in again) return again.outcome;
    keysNow = again.keys;
    if (keysNow.size === 0) {
      sizeCheck = { state: "nothing_annexed", checked: 0, unsized: 0, pages: 0, files: 0 };
      break;
    }
    if (pending.length === 0) {
      // Nothing was sent in this round, so no byte of it followed the listing in hand: that
      // listing judges the keys as they are now. After the reconcile every key it showed
      // missing or at another size is pending, so with nothing pending it shows none; one it
      // still shows is a key that changed under this run, and the run ends rather than goes
      // round without sending. Without a listing, a fresh stamp covered the set, and still does
      // if the keys are the ones it covered.
      if (listing !== null) {
        const now = checkSizes(keysNow, listing.sizes);
        const unsent = [...now.wrongSize, ...now.notAtRemote];
        if (unsent.length > 0) {
          return unverifiable(
            `the listing of the remote does not show ${displayName(unsent[0]?.path ?? "")}${unsent.length > 1 ? ` and ${unsent.length - 1} more` : ""} at the size the annex key declares, and this run sent nothing for it; re-run the command`,
          );
        }
        sizeCheck = {
          state: "listed",
          checked: now.checked,
          unsized: now.unsized,
          pages: listing.pages,
          files: keysNow.size,
        };
        break;
      }
      if (fingerprintKeys(keysNow) === startFingerprint) {
        sizeCheck = { state: "fresh", checked: 0, unsized: 0, pages: 0, files: keysNow.size };
        break;
      }
    }

    // Something was sent, or the stamp no longer covers the keys: only a listing taken now can
    // say what the remote holds.
    const next = await listRemote(keysNow.size);
    if ("error" in next) return unverifiable(next.error);
    listing = next;
  }

  return {
    status: "ok",
    total: annexedBefore.size,
    attempted,
    confirmed,
    sent,
    output,
    sizeCheck,
    sizeCheckFingerprint: fingerprintKeys(keysNow),
    reconciled,
    annexedPaths: annexedBefore,
    smallNotAnnexed,
  };
}

/**
 * The lines that name the files a size check failed, up to `limit` of each verdict: a wrong size
 * with both sizes, and an object that is not at the remote. Pure.
 */
function describeSizeCheckFailure(
  failure: { wrongSize: WrongSizeFile[]; notAtRemote: Array<{ path: string }> },
  limit = 5,
): string[] {
  const lines: string[] = [];
  for (const file of failure.wrongSize.slice(0, limit)) {
    lines.push(
      `    ${displayName(file.path)}: ${file.found} bytes at the remote, ${file.declared} bytes declared by its annex key`,
    );
  }
  if (failure.wrongSize.length > limit) {
    lines.push(`    ... and ${failure.wrongSize.length - limit} more at another size`);
  }
  for (const file of failure.notAtRemote.slice(0, limit)) {
    lines.push(`    ${displayName(file.path)}: not at the remote, though this run sent it`);
  }
  if (failure.notAtRemote.length > limit) {
    lines.push(`    ... and ${failure.notAtRemote.length - limit} more not at the remote`);
  }
  return lines;
}

/**
 * What to do about a failed size check. It fails only on a file this run sent, for the first time
 * or again, and each run sends a file at most once; a re-run lists the remote, withdraws the
 * record of a file not there at its size and sends it once more, so the sentence says that, and
 * that a file failing again is for support. `datasetId` is named in it when the caller knows it.
 */
export function sizeCheckFailureAdvice(
  failure: { wrongSize: unknown[]; notAtRemote: unknown[] },
  datasetId?: string,
): string[] {
  const n = failure.wrongSize.length + failure.notAtRemote.length;
  if (n === 0) return [];
  const one = n === 1;
  const it = one ? "it" : "them";
  return [
    `${one ? "This file was" : "These files were"} sent in this run, and the listing taken afterwards still does not show ${it} at the size ${one ? "its" : "their"} annex key declares. Each run sends a file at most once: re-running lists the remote again, withdraws the record of a file not there at its size and sends ${it} once more. If ${one ? "it fails" : "they fail"} the size check again, write to support@nemar.org with the dataset id${datasetId ? ` (${datasetId})` : ""} and the file ${one ? "name" : "names"} above.`,
  ];
}

/** The one-line count of a failed size check, for the upload and the push alike. */
export function sizeCheckFailureHeadline(failure: {
  total: number;
  wrongSize: unknown[];
  notAtRemote: unknown[];
}): string {
  const bad = failure.wrongSize.length + failure.notAtRemote.length;
  const parts: string[] = [];
  if (failure.wrongSize.length > 0) parts.push(`${failure.wrongSize.length} at another size`);
  if (failure.notAtRemote.length > 0) parts.push(`${failure.notAtRemote.length} not there at all`);
  return `${bad} of ${failure.total} annexed data files are not at the S3 remote at the size their annex key declares, though this run sent ${bad === 1 ? "it" : "them"} (${parts.join(", ")})`;
}

/** What {@link recoverBlockedTracking} managed to do. */
export interface BlockedRecovery {
  /** Files taken out of the index, or null when that did not complete. */
  unstaged: number | null;
  /** The blocked files that were staged, so the ones that needed unstaging. */
  staged: string[];
  /** What went wrong, when something did. */
  error?: string;
}

/**
 * Make a blocked upload re-runnable.
 *
 * A data file git-annex refused is left staged as a plain git blob, and the
 * tracking step is stamped complete. Re-running after fixing the cause would then
 * do nothing: `git annex add` only considers files git sees as new or modified, so
 * on a staged, unmodified file it exits 0 and changes nothing (ADR 0060, verified
 * against git-annex 10.20260901). So the blob is dropped from the index (the file
 * stays on disk, untouched) and the stamp is cleared; the next run finds the file
 * untracked, adds it afresh, and annexes it if the cause is gone.
 *
 * The stamp is cleared FIRST, before anything that can fail. Unstaging can stop
 * half way (an index lock, a later chunk), and a user who then fixes the cause by
 * hand leaves nothing untracked, so nothing would ever reopen the tracking step;
 * with the stamp already gone, the next run tracks again. That run's `git annex add`
 * is still a no-op on a blob left staged, so it finds the file blocked once more;
 * {@link transferAnnexedData} answers a blocked verdict by calling this and then
 * adding the files again in the same run, so a cause fixed in the meantime takes
 * effect in the same run. A file that was never
 * staged because `.gitignore` matches it (git-annex skips an ignored file silently,
 * while the upload plan is `find`-based and lists it) has nothing to unstage; the
 * stamp alone is what the re-run needs once the pattern is fixed. Never throws: what
 * failed comes back in `error`, and `unstaged` is null only when unstaging itself did
 * not complete.
 */
export async function recoverBlockedTracking(
  absolutePath: string,
  progress: UploadProgress,
  blockedPaths: string[],
): Promise<BlockedRecovery> {
  clearStepCompleted(progress, "tracking");
  const saved = writeUploadProgress(absolutePath, progress);

  let staged = blockedPaths;
  let unstaged: number | null = null;
  const problems: string[] = [];
  try {
    const tracked = await listTrackedPaths(absolutePath);
    staged = blockedPaths.filter((p) => tracked.has(p));
    await unstageTrackedPaths(absolutePath, staged);
    unstaged = staged.length;
  } catch (e) {
    problems.push(errorDetail(e));
  }
  if (!saved) {
    problems.push(
      "the upload progress could not be saved, so the next run may skip the tracking step; if it does, run the upload with --restart",
    );
  }
  return { unstaged, staged, ...(problems.length > 0 ? { error: problems.join("; ") } : {}) };
}

/**
 * First few paths, then a count of the rest; shared by the step's failure messages. Each
 * name goes through {@link displayName}, so a newline in one cannot split its bullet.
 */
function previewPaths(paths: string[], limit = 5): string[] {
  const lines = paths.slice(0, limit).map((p) => `  - ${displayName(p)}`);
  if (paths.length > limit) lines.push(`  ... and ${paths.length - limit} more`);
  return lines;
}

/** A word for a POSIX shell: single-quoted, so spaces, globs and quotes survive. */
function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The most paths worth printing in a command; past it the re-run does the work. */
const MAX_PRINTED_UNSTAGE_PATHS = 50;

/**
 * The lines printed when large data files were not annexed, from what
 * {@link recoverBlockedTracking} did. When unstaging did not complete, the exact
 * command is printed with every path quoted for a shell (and `--literal-pathspecs`,
 * so a name with a `*` in it means itself); past {@link MAX_PRINTED_UNSTAGE_PATHS}
 * paths, or when a name has a control character no command can carry, it says instead
 * that the re-run unstages them. When unstaging did complete and something else went
 * wrong (the progress file could not be saved), it says that and offers no command
 * for work already done. Pure; exported for tests.
 */
export function describeBlockedTracking(
  blocking: Array<{ path: string; size: number }>,
  recovery: BlockedRecovery,
): string[] {
  const paths = blocking.map((f) => f.path);
  const lines = [
    `${countDataFiles(blocking.length)} over ${describeAnnexSizeThreshold()} ${blocking.length === 1 ? "was" : "were"} not added to git-annex and would be committed to git instead of uploaded to S3:`,
    ...previewPaths(paths),
  ];
  if (recovery.unstaged !== null) {
    lines.push(
      recovery.unstaged > 0
        ? `  ${recovery.unstaged} of them ${wasWere(recovery.unstaged)} unstaged so the next run can annex them; the files themselves are untouched.`
        : "  None of them was staged, so nothing needed unstaging.",
    );
    if (recovery.error) lines.push(`  But: ${recovery.error}.`);
  } else {
    lines.push(`  Could not finish making the next run able to annex them: ${recovery.error}.`);
    if (recovery.staged.length === 0) {
      lines.push("  None of them is staged, so fixing the cause is all that is left.");
    } else if (recovery.staged.length > MAX_PRINTED_UNSTAGE_PATHS) {
      lines.push(
        `  ${recovery.staged.length} paths are involved; the next run tries again, unstaging them.`,
      );
    } else if (!recovery.staged.every(isPrintableInCommand)) {
      lines.push(
        "  A name has a character that cannot go in a command; the next run tries again, unstaging them.",
      );
    } else {
      lines.push(
        "  The next run tries again; to do it now, run this in the dataset directory:",
        `    git --literal-pathspecs rm --cached --quiet --ignore-unmatch -- ${recovery.staged.map(shellQuote).join(" ")}`,
      );
    }
  }
  lines.push(
    "  Find out why git-annex declined them, fix that, then re-run `nemar dataset upload`:",
    "    - a .gitattributes `annex.largefiles` setting overrides NEMAR's annex policy",
    "    - a .gitignore pattern matches the file: git-annex skips an ignored file without saying so, while the upload plan lists every file on disk",
  );
  return lines;
}

/** What step 9 hands to the steps after it. */
export interface S3StepState {
  progress: UploadProgress;
  /**
   * Every annexed path step 9 listed before it copied, or null when the dataset has no
   * annexed file. Optional input to the save step.
   */
  annexedPaths: Set<string> | null;
  /**
   * What the push after this step vouches for (#2675): the `nemar-s3` this invocation configured,
   * from the backend's credentials response, or `{}` when step 9 did not open the remote here (a
   * dataset with no annexed file; the push then expects only NEMAR's pinned defaults). Never built from `.nemar/config.json`, which
   * a resumed upload reads and its user can edit.
   */
  expectedRemotes: ExpectedRemotes;
}

/** The special remote the upload copies to. */
export const S3_REMOTE_NAME = "nemar-s3";

/**
 * Whether `remote` is a special remote configured in this repository. Asked of the
 * local git config (`remote.<name>.annex-uuid`, which `initremote` and `enableremote`
 * both write), not of `git annex info`: that command also computes statistics and
 * took 3.9 s on a dataset of 10,000 annexed files, against a millisecond here. An
 * EMPTY value counts as not configured: `git config --get` exits 0 for it, and
 * git-annex then fails every call that names the remote with an internal trace that no
 * retry repairs, where treating the remote as absent lets `enableremote` write it again.
 * Only exit status 1 means the key is absent; any other failure (3 and 128 are a config
 * file git could not read or parse) throws, because "not configured" would send the
 * caller to reconfigure a repository whose config could not be read.
 */
export async function specialRemoteConfigured(
  absolutePath: string,
  remote: string,
): Promise<boolean> {
  const { stdout, stderr, exitCode } = await runCommand(
    ["git", "config", "--get", `remote.${remote}.annex-uuid`],
    { cwd: absolutePath },
  );
  if (exitCode === 1) return false;
  if (exitCode !== 0) throw new Error(commandFailure("git config", stderr, exitCode));
  return stdout.trim().length > 0;
}

/**
 * Annexed paths the location log does not record at `remote`. When the remote is not
 * configured in this repository at all, nothing can be recorded there, so every
 * annexed path is pending. Throws when git-annex cannot be read, which callers must
 * not take for "nothing pending".
 */
export async function listPendingAtRemote(absolutePath: string, remote: string): Promise<string[]> {
  const pending = (await specialRemoteConfigured(absolutePath, remote))
    ? await listAnnexedPathsNotAt(absolutePath, remote)
    : await listAnnexedPaths(absolutePath);
  return [...pending].sort();
}

/**
 * What a copy to `remote` could still send from this clone: annexed paths whose content is here and
 * that the location log does not record there; and how many more are recorded neither here nor there.
 */
export async function listUnsentHere(
  absolutePath: string,
  remote: string,
): Promise<{ unsent: string[]; nowhere: number }> {
  const pending = await listPendingAtRemote(absolutePath, remote);
  if (pending.length === 0) return { unsent: [], nowhere: 0 };
  const notHere = await listAnnexedPathsNotAt(absolutePath, "here");
  const unsent = pending.filter((path) => !notHere.has(path));
  return { unsent, nowhere: pending.length - unsent.length };
}

/**
 * Makes the special remote ready to copy to and says which credentials to use (none
 * for a remote that needs none). `remoteIdentity` describes the effective target without
 * credentials, so a resume can only reuse a stamp for the destination it checked. The
 * production version asks the backend for STS credentials and configures the S3 remote;
 * a test can register a `directory` remote and return its directory as the identity.
 */
export interface OpenedRemote {
  credentials?: S3Credentials;
  /** Present for STS-backed remotes so a bounded copy can renew before expiry. */
  lease?: CredentialLease;
  renewLease?: () => Promise<CredentialLease>;
  remoteIdentity?: string;
  /** The remote as the backend named it, for the push to vouch for (see {@link S3StepState}). */
  expectedRemotes?: ExpectedRemotes;
  /**
   * How this remote's content is listed for the size check (#1934). Required, so every way of
   * opening a remote decides it: the production remote lists the backend's bucket, region and
   * prefix with the current lease; a test's directory remote lists its store directory.
   */
  inventory: ListInventory;
  /** Why `inventory` may not list the place the remote stores to; see `copyAnnexedToRemote`. */
  checkPlace: () => Promise<string | null>;
}

export type OpenRemote = () => Promise<Step<OpenedRemote>>;

/** The production {@link OpenRemote}: STS credentials from the backend, then the S3 remote. */
function openS3Remote(
  absolutePath: string,
  datasetInfo: DatasetInfo,
  testEndpoint?: string,
): OpenRemote {
  return async () => {
    // Get STS credentials for S3 access
    let spinner = ora("Requesting upload credentials...").start();
    let creds: Awaited<ReturnType<typeof requestUploadCredentials>>;
    try {
      creds = await requestUploadCredentials(datasetInfo.dataset_id);
      spinner.succeed(credentialsReceivedLine("Upload", creds.credentials.expiration));
    } catch (credError) {
      spinner.fail(`Could not get upload credentials: ${errorDetail(credError)}`);
      console.log(chalk.red("  Upload credentials are required for S3 access."));
      if (!(credError instanceof StorageLocationError)) {
        console.log(chalk.dim("  Re-run the command to retry."));
      }
      return FAIL;
    }

    // Configure S3 special remote (idempotent: enables existing if already created)
    spinner = ora("Configuring S3 remote...").start();
    const config = {
      name: S3_REMOTE_NAME,
      bucket: creds.s3.bucket,
      prefix: creds.s3.prefix,
      region: creds.s3.region,
      publicUrl: datasetInfo.s3_config.public_url,
      ...(testEndpoint ? { testEndpoint } : {}),
    };
    const credentials = toS3Credentials(creds.credentials);
    let adoptUuid: string | undefined;
    if (!(await annexRemoteExists(absolutePath, S3_REMOTE_NAME))) {
      const origin = await fetchOriginAnnexBranch(absolutePath);
      const preflight = annexUuidPreflightAction(
        await preflightBucketAnnexUuid(absolutePath, {
          bucket: config.bucket,
          prefix: config.prefix,
          region: config.region,
          originAnnex: origin.state,
          env: {
            ...awsCredentialEnv(credentials),
            ...(testEndpoint ? { [TEST_S3_ENDPOINT_ENV]: testEndpoint } : {}),
          },
          adoptWhenNothingPushed: true,
        }),
      );
      if ("refuse" in preflight) {
        spinner.fail(preflight.refuse);
        console.log(
          chalk.dim(
            "  Nothing was configured or uploaded; re-running will not help. Send this message to the NEMAR administrators.",
          ),
        );
        return FAIL;
      }
      if ("warn" in preflight) {
        console.warn(`${preflight.warn}${origin.error ? ` (${origin.error})` : ""}`);
      }
      if ("adopt" in preflight) {
        adoptUuid = preflight.adopt;
        // Every first upload to staged storage adopts: the server wrote the marker (ADR 0194).
        if (!isStagedObjectsPrefix(config.prefix)) {
          spinner.text = "Adopting the S3 remote an interrupted upload left (nothing was pushed)";
        }
      }
    }
    const s3Result = await configureS3Remote(absolutePath, config, credentials, undefined, {
      adoptUuid,
    });
    if (!s3Result.success) {
      spinner.fail(`Failed to configure S3 remote: ${s3Result.error}`);
      if (!s3Result.final) console.log(chalk.dim("  Re-run the command to retry."));
      return FAIL;
    }
    if (adoptUuid) {
      const uuid = await getRemoteUuid(absolutePath, S3_REMOTE_NAME);
      if (uuid !== adoptUuid) {
        spinner.fail(
          `Expected adopted nemar-s3 uuid ${adoptUuid}; git-annex reports ${uuid ?? "none"}.`,
        );
        return FAIL;
      }
    }
    spinner.succeed("S3 remote configured");
    const lease = leaseFromResponse(credentials, creds.credentials.expiration);
    return ok({
      credentials: lease.credentials,
      lease,
      renewLease: async () => {
        return renewedLeaseFor(creds.s3, await requestUploadCredentials(datasetInfo.dataset_id));
      },
      // STS credentials authenticate the request but do not identify its destination.
      // Include every effective annex S3 option so a resume against another environment,
      // bucket, region, prefix, or public URL cannot reuse the previous target's stamp.
      remoteIdentity: JSON.stringify([S3_REMOTE_NAME, buildS3RemoteArgs(config)]),
      // The backend's bucket, region and prefix, and its marker read with these credentials:
      // never the local config's `s3_config`, which a resumed upload reads from disk.
      expectedRemotes: expectedFromS3Config(creds.s3, awsCredentialEnv(credentials)),
      // Listed where the BACKEND says the dataset's objects are, with the lease current at the
      // time: never the local config, the environment's AWS keys or an endpoint of its own.
      inventory: s3Inventory({
        bucket: creds.s3.bucket,
        region: creds.s3.region,
        prefix: creds.s3.prefix,
        ...(testEndpoint ? { testEndpoint } : {}),
      }),
      // The remote was just configured for this place; the check still reads what its
      // `remote.log` records, so an enable that did not take is never reconciled against it.
      checkPlace: () =>
        listedPlaceProblem(absolutePath, S3_REMOTE_NAME, {
          bucket: creds.s3.bucket,
          prefix: creds.s3.prefix,
          region: creds.s3.region,
        }),
    });
  };
}

/**
 * Forget the size-check stamp and write that to disk at once: what the upload tells
 * {@link copyAnnexedToRemote} to do before the location log changes or a byte is sent.
 */
export function dropSizeCheckStamp(absolutePath: string, progress: UploadProgress): void {
  clearSizeChecked(progress);
  writeUploadProgress(absolutePath, progress);
}

/**
 * The line that says how the files already recorded at the remote were confirmed: by the one
 * listing the plan was made from, which covered `listedObjects` objects, not by a request per
 * file. Null when nothing is recorded or no listing was taken (a fresh size-check stamp, which
 * the success line states). Pure; exported for tests.
 */
export function describeRecordedCoverage(plan: S3CopyPlan): string | null {
  if (plan.recorded === 0 || plan.listedObjects === null) return null;
  const count = (n: number, one: string, many: string) =>
    `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  return `  The listing of the S3 remote covered ${count(plan.listedObjects, "object", "objects")}; it confirmed the ${count(plan.recorded, "data file", "data files")} already recorded there, with no request per file.`;
}

/**
 * Open the remote, copy, and turn what happened into side effects: what to print, which
 * files to record as uploaded, what to undo. All of it hangs off the outcome of
 * {@link copyAnnexedToRemote}, which decides; this function only acts, and is exported
 * so a test can drive it with a real directory remote.
 *
 * A blocked verdict (a large data file git-annex declined) is answered here, once: the
 * staged blobs are unstaged, the files are added again, and the copy decision is taken a
 * second time. If the cause was fixed since the run that staged them, the second
 * decision passes and this run finishes; if it was not, the second verdict is the same,
 * the blobs are unstaged once more, and the run fails with the reason.
 *
 * The credentials git-annex caches under `.git/annex/creds` are removed at the START
 * (a run killed by a signal mid-copy leaves them behind) and on EVERY exit after the
 * remote was opened, including a remote that failed to open: a failed `initremote` has
 * already written them (mode 600, STS keys) by the time it fails.
 */
export async function transferAnnexedData(args: {
  absolutePath: string;
  progress: UploadProgress;
  addTargets: Array<{ path: string; size: number; mtimeMs?: number; type?: string }>;
  dataFiles: Array<{ path: string; size: number }>;
  jobs: number;
  annexJobs?: number;
  openRemote: OpenRemote;
  /** Test-only cap for exercising multiple genuine API leases in a small repo. */
  copyBatchMaxFiles?: number;
}): Promise<Step<{ annexedPaths: Set<string>; expectedRemotes: ExpectedRemotes }>> {
  const { absolutePath, progress, addTargets } = args;
  let spinner: Ora | null = null;
  const fail = (message: string): void => {
    if (spinner) spinner.fail(message);
    else console.log(chalk.red(message));
  };

  await clearAnnexCredentials(absolutePath);
  let outcome: S3CopyOutcome;
  let recovery: BlockedRecovery | null = null;
  let retracked = 0;
  let expectedRemotes: ExpectedRemotes = {};
  try {
    const opened = await args.openRemote();
    if (opened.status === "fail") return FAIL;
    expectedRemotes = opened.value.expectedRemotes ?? {};
    const copyArgs = {
      absolutePath,
      remote: S3_REMOTE_NAME,
      remoteIdentity: opened.value.remoteIdentity,
      addTargets,
      dataFiles: args.dataFiles,
      jobs: args.jobs,
      credentials: opened.value.credentials,
      lease: opened.value.lease,
      renewLease: opened.value.renewLease,
      datasetId: progress.dataset_id,
      batchMaxFiles: args.copyBatchMaxFiles,
      onCredentialsRenewed: (count: number, reason: string) => {
        const line = `Renewed upload credentials (${reason}; renewal ${count})`;
        if (spinner) {
          spinner.info(line);
          spinner = ora("Uploading data files to S3...").start();
        } else {
          console.log(chalk.dim(`  ${line}`));
        }
      },
      onRenewRetry: (attempt: number, delayMs: number, error: unknown) => {
        const line = renewRetryLine(attempt, delayMs, error);
        if (spinner) {
          spinner.info(line);
          spinner = ora("Uploading data files to S3...").start();
        } else {
          console.log(chalk.dim(`  ${line}`));
        }
      },
      inventory: opened.value.inventory,
      checkPlace: opened.value.checkPlace,
      skipSizeCheck: (count: number, fingerprint: string) =>
        isSizeCheckFresh(progress, count, fingerprint),
      // On disk before the location log changes and before the first byte goes out.
      onMaySend: () => dropSizeCheckStamp(absolutePath, progress),
      onListing: (files: number, page: number) => {
        const line = `Listing the S3 remote to check the sizes of ${countDataFiles(files)}${page > 0 ? ` (page ${page.toLocaleString()} read)` : ""}...`;
        if (spinner) spinner.text = line;
        else spinner = ora(line).start();
      },
      onPlan: (plan: S3CopyPlan) => {
        // The listing that came before the plan had its own spinner.
        if (spinner) {
          spinner.stop();
          spinner = null;
        }
        const { wrongSize, absent } = plan.reconciled;
        const toSend = wrongSize + absent - plan.withdrawnNoContent;
        const where =
          wrongSize > 0 && absent > 0
            ? "at another size or not there"
            : wrongSize > 0
              ? "at another size"
              : "not there";
        if (toSend > 0) {
          console.log(
            chalk.yellow(
              `  ${countDataFiles(toSend)} recorded at the S3 remote ${wasWere(toSend)} ${where} in its listing: withdrawn from the location log, to be sent again`,
            ),
          );
        }
        if (plan.withdrawnNoContent > 0) {
          const n = plan.withdrawnNoContent;
          console.log(
            chalk.yellow(
              `  ${countDataFiles(n)} recorded at the S3 remote ${wasWere(n)} ${where} in its listing: withdrawn from the location log, and not sent, because ${n === 1 ? "its" : "their"} content is not in this repository`,
            ),
          );
        }
        const { inGit, leftOut } = plan.smallNotAnnexed;
        if (inGit.length > 0) {
          console.log(
            chalk.dim(
              `  ${inGit.length} small data file(s) (<= ${describeAnnexSizeThreshold()}) were stored in git rather than the annex:`,
            ),
          );
          for (const line of previewPaths(inGit, 3)) console.log(chalk.dim(line));
        }
        if (leftOut.length > 0) {
          console.log(
            chalk.yellow(
              `  Warning: ${leftOut.length} small data file(s) (<= ${describeAnnexSizeThreshold()}) are in neither git nor the annex and will NOT be uploaded; a .gitignore pattern probably matches them:`,
            ),
          );
          for (const line of previewPaths(leftOut, 3)) console.log(chalk.yellow(line));
        }
        const coverage = describeRecordedCoverage(plan);
        if (coverage) console.log(chalk.dim(coverage));
        if (plan.pending > 0) {
          spinner = ora(
            `Uploading ${countDataFiles(plan.pending)} in ${plan.copyBatchCount.toLocaleString()} ${plan.copyBatchCount === 1 ? "copy batch" : "copy batches"} to S3...`,
          ).start();
        }
      },
    };
    outcome = await copyAnnexedToRemote(copyArgs);
    while (outcome.status === "blocked") {
      const blocked = outcome.blocking.map((f) => f.path);
      recovery = await recoverBlockedTracking(absolutePath, progress, blocked);
      if (retracked > 0 || recovery.unstaged === null) break;
      // The blobs are out of the index. Add the files again: a cause fixed since the run
      // that staged them lets git-annex take them now. If it was not fixed, the verdict
      // below is the same and the loop ends, with the blobs unstaged once more.
      const added = await trackDataFiles(absolutePath, blocked, {
        annexJobs: args.annexJobs,
        onInactivityWarning: (idleMs) => {
          spinner = persistOptionalSpinnerWarning(spinner, trackingInactivityWarning(idleMs));
        },
      });
      if (!added.success) {
        console.log(chalk.red(`Failed to track data files: ${added.error}`));
        // The recovery before it may have had its own trouble (an unsaved progress file);
        // that account is the only record of it.
        if (recovery.error)
          console.log(chalk.yellow(`The recovery before it also reported: ${recovery.error}`));
        console.log(chalk.yellow("Re-run the same command to resume tracking."));
        return FAIL;
      }
      retracked = blocked.length;
      outcome = await copyAnnexedToRemote(copyArgs);
    }
  } finally {
    // Cached STS credentials are cleared whatever the outcome, so downloads use the
    // public URL.
    await clearAnnexCredentials(absolutePath);
  }

  const blockedCheckRan =
    outcome.status === "ok" ||
    outcome.status === "copy_failed" ||
    outcome.status === "incomplete" ||
    outcome.status === "size_check_failed" ||
    outcome.status === "unverifiable";
  if (retracked > 0 && blockedCheckRan) {
    // The recovery cleared the tracking stamp; the add that followed it is what completed
    // the step, so say so, or the next run adds the whole list again. Only a verdict that
    // got past the not-annexed check says the files are annexed now: a second verdict that
    // could not read the log says nothing.
    markStepCompleted(progress, "tracking");
    writeUploadProgress(absolutePath, progress);
    console.log(
      chalk.dim(
        `  ${countDataFiles(retracked)} git-annex had declined ${wasWere(retracked)} unstaged and added again; ${retracked === 1 ? "it is" : "they are"} annexed now.`,
      ),
    );
  }

  if (outcome.status !== "ok") {
    // No failed run leaves a size-check stamp behind, whatever it failed on: a later run with
    // nothing pending must list the remote, not ride a stamp from before this one.
    clearSizeChecked(progress);
    writeUploadProgress(absolutePath, progress);
  }

  switch (outcome.status) {
    case "unreadable":
      console.log(chalk.red(`Could not read the annex location log: ${outcome.error}`));
      console.log(chalk.yellow("Re-run the same command to retry."));
      return FAIL;
    case "blocked": {
      // `recovery` is set by the loop above whenever the verdict is blocked.
      const recovered = recovery ?? { unstaged: null, staged: [], error: "no recovery ran" };
      for (const line of describeBlockedTracking(outcome.blocking, recovered)) {
        console.log(line.startsWith("    ") ? chalk.yellow(line) : chalk.red(line));
      }
      return FAIL;
    }
    case "copy_failed":
      fail(`S3 upload failed: ${outcome.error}`);
      for (const line of describeLogChanges(outcome.changes, S3_REMOTE_NAME)) {
        console.log(chalk.yellow(line));
      }
      console.log(chalk.yellow("Re-run the same command to resume uploading."));
      return FAIL;
    case "unverifiable":
      fail(`Could not verify the S3 upload: ${outcome.error}`);
      console.log(
        chalk.yellow(
          `Nothing was marked uploaded. ${describeLogAfterUnverified(outcome.changes, S3_REMOTE_NAME)}`,
        ),
      );
      console.log(chalk.yellow("Re-run the same command to retry."));
      return FAIL;
    case "size_check_failed":
      fail(`S3 upload failed the size check: ${sizeCheckFailureHeadline(outcome)}`);
      for (const line of describeSizeCheckFailure(outcome)) console.log(chalk.red(line));
      console.log(chalk.yellow("Nothing was marked uploaded."));
      for (const line of describeLogChanges(outcome.changes, S3_REMOTE_NAME)) {
        console.log(chalk.yellow(line));
      }
      for (const line of sizeCheckFailureAdvice(outcome, progress.dataset_id)) {
        console.log(chalk.yellow(line));
      }
      return FAIL;
    case "incomplete": {
      fail(
        `S3 upload incomplete: ${outcome.missing.length} of ${outcome.total} annexed data files are not recorded at the S3 remote`,
      );
      for (const line of previewPaths(outcome.missing)) console.log(chalk.red(line));
      // The fetch command for the files that have no content here follows below.
      for (const line of describeLogChanges(outcome.changes, S3_REMOTE_NAME, { getHint: false })) {
        console.log(chalk.red(line));
      }
      const lost = outcome.lostAtRemote.length;
      if (lost > 0) console.log(chalk.red(describeLostAtRemote(lost)));
      const n = outcome.notLocal.length;
      if (n > 0) {
        const first = outcome.notLocal[0];
        // One printable name that is known to be the only one is spelled out; anything
        // else gets the command that means exactly this set (content absent here and
        // absent at the remote).
        const explicit = n === 1 && outcome.notLocalKnown && isPrintableInCommand(first);
        const command = explicit
          ? `git annex get -- ${shellQuote(first)}`
          : `git annex get --not --in ${S3_REMOTE_NAME}`;
        const some = `${missingWithoutContent(n, outcome.notLocalKnown)} no content in this repository, so ${n === 1 ? "it cannot" : "they cannot"} be uploaded from here.`;
        console.log(
          chalk.yellow(
            `${some} ${lost > 0 ? "Get the content from another copy of the dataset" : `Fetch ${n === 1 ? "it" : "them"}`} with \`${command}\`, then re-run.`,
          ),
        );
      } else if (!outcome.notLocalKnown) {
        console.log(
          chalk.yellow(
            `Which of them have no content in this repository could not be read. If re-running does not help, fetch the missing content with \`git annex get --not --in ${S3_REMOTE_NAME}\`, then re-run.`,
          ),
        );
      } else {
        console.log(chalk.yellow("Re-run the same command to resume uploading."));
      }
      return FAIL;
    }
    case "ok":
      break;
  }

  // Only now, with every file recorded at the remote, is anything marked uploaded.
  for (const file of addTargets) {
    // Refresh the recorded size/mtime so a re-uploaded changed file
    // stops registering as changed on the next run (#884).
    markFileUploaded(progress, file.path, { size: file.size, mtimeMs: file.mtimeMs });
  }
  // The size-check stamp is written only for a listing read in THIS run: a run that relied on
  // a fresh stamp leaves that stamp's time alone, so it cannot be renewed without a listing.
  if (outcome.sizeCheck.state === "listed" && outcome.sizeCheckFingerprint !== null) {
    markSizeChecked(progress, outcome.sizeCheck.files, outcome.sizeCheckFingerprint);
  }
  writeUploadProgress(absolutePath, progress);
  const sizeLine = [formatReconcile(outcome.reconciled), formatSizeCheck(outcome.sizeCheck)]
    .filter(Boolean)
    .join("; ");
  const copySummary = formatUploadSummary(outcome.total, outcome.attempted, outcome.confirmed, {
    sent: outcome.sent,
    output: outcome.output,
    sizeCheck: outcome.sizeCheck.state,
  });
  const summary = sizeLine ? `${copySummary}; ${sizeLine}` : copySummary;
  // A summary that says something is unknown is a warning, not a success line.
  const uncertain = outcome.output !== "understood";
  if (spinner) {
    if (uncertain) (spinner as Ora).warn(summary);
    else (spinner as Ora).succeed(summary);
  } else console.log(uncertain ? chalk.yellow(summary) : summary);
  return ok({ annexedPaths: outcome.annexedPaths, expectedRemotes });
}

/**
 * Step 9: Upload data files to S3 via the git-annex S3 special remote, and
 * confirm every annexed key is there at the size it declares (#1934). The
 * persisted "s3_upload" step means "size-checked" and is never taken on its own
 * word: a dataset with any annexed file opens the remote on every run, and only
 * a fresh size-check stamp for the same destination, files and keys spares the
 * listing. Returns the (possibly newly initialized) progress so the finalize
 * steps share one instance, and the annexed paths it listed (see
 * {@link S3StepState}).
 *
 * git-annex tracking (#884) is its own persisted "tracking" step, adds only
 * the files that need it (not the whole tree), and runs BEFORE the
 * credential request so a multi-hour add on a multi-TB dataset cannot burn
 * the 2h STS window. On resume with an unchanged file list the add is
 * skipped entirely; a changed list clears the step (see the merge loop
 * below). The skip decision never trusts the progress file alone: the git
 * index is consulted first (computeAddTargets), the location log is asked what
 * the remote lacks (`listPendingAtRemote`, even when there is nothing to add), and
 * the log is checked again after the copy before anything is marked uploaded, so a
 * progress file that outlived its .git state cannot fake availability.
 *
 * `deps.openRemote` replaces how the remote is opened (credentials and S3
 * configuration); nothing else differs.
 */
export async function uploadDataToS3(
  absolutePath: string,
  options: { jobs: string; annexJobs?: string },
  dataFiles: UploadFileEntry[],
  filesToUpload: Array<{ path: string; size: number; mtimeMs?: number }>,
  uploadProgress: UploadProgress | null,
  datasetInfo: DatasetInfo,
  deps: {
    openRemote?: OpenRemote;
    /**
     * TEST ONLY: the local S3 stand-in the production remote is pointed at
     * (`S3RemoteConfig.testEndpoint`). Not set by this path; where the CLI sets a test endpoint, it
     * takes it only from `loopbackTestEndpoint` (a loopback host, or none).
     */
    testEndpoint?: string;
    /** Test hook: lets a small file reach the index priming (ADR 0100). */
    primeMinBytes?: number;
    /** Test hook: runs in each chunk's window while the filter process is out (after the add). */
    primeOnSuspended?: (chunk: number) => void;
    /** Test hook: the priming's chunk size, so a test can reach a second chunk. */
    primeChunkPaths?: number;
    /** Test hook: where the priming's spinner writes, so a test can read its lines. */
    primeSpinnerStream?: NodeJS.WritableStream;
  } = {},
): Promise<Step<S3StepState>> {
  let progress = uploadProgress;
  let spinner: Ora;
  // The annexed paths step 9 listed, handed on so the save step need not walk the
  // tree for them again. Stays null when step 9 did not run its copy.
  let annexedPaths: Set<string> | null = null;
  // What the push vouches for: set only when this invocation opened the remote (S3StepState).
  let expectedRemotes: ExpectedRemotes = {};
  // Initialize progress tracking if not already present
  if (!progress) {
    progress = initUploadProgress(absolutePath, datasetInfo.dataset_id, dataFiles);
  } else {
    // A completed git-annex tracking pass only covers the file list it saw;
    // new or size-changed files invalidate it so the add re-runs (#884).
    if (isStepCompleted(progress, "tracking") && hasFileListChanged(progress, dataFiles)) {
      clearStepCompleted(progress, "tracking");
      console.log(chalk.dim("  Data files changed since the last run; re-running git-annex add"));
    }
    // Add any new files to progress tracking
    for (const file of dataFiles) {
      if (!progress.files[file.path]) {
        progress.files[file.path] = {
          status: "pending",
          size: file.size,
          mtimeMs: file.mtimeMs,
          updated_at: new Date().toISOString(),
        };
      }
    }
    writeUploadProgress(absolutePath, progress);
  }

  // Reconcile against ACTUAL git state, not just the progress file: the
  // progress file can survive while .git does not match it (#884 review).
  // Cheap index read; no content access -- runs even when "s3_upload" is
  // already marked complete (#1070). A prior run's completion stamp must
  // not hide data files added to the dataset since then: filesToUpload
  // (computed by the caller from the current file list) can be non-empty
  // even though "s3_upload" is stamped, and computeAddTargets can also
  // surface git-untracked files the stamp knows nothing about. Either way,
  // reopening the gate below is what lets a resumed upload actually pick
  // those files up instead of silently skipping them forever.
  let trackedPaths: Set<string>;
  try {
    trackedPaths = await listTrackedPaths(absolutePath);
  } catch (indexError) {
    console.log(chalk.red(`Failed to read the git index: ${errorDetail(indexError)}`));
    console.log(chalk.dim("  Re-run the command to retry."));
    return FAIL;
  }
  const addTargets = computeAddTargets(filesToUpload, dataFiles, trackedPaths);
  const annexJobs =
    options.annexJobs === undefined ? DEFAULT_UPLOAD_ANNEX_JOBS : Number(options.annexJobs);

  // The same reconcile against the OTHER record: the location log. An annexed file
  // the log does not record at the remote needs copying whether or not anything is
  // left to add, and "no add targets" says nothing about it (a file tracked in an
  // earlier run and never copied, or annexed by the save's `git add -A` after the
  // copy). Asking costs one walk of the log.
  let notAtRemote: string[];
  let remoteConfigured: boolean;
  // Whether the dataset has any annexed file at all: one is enough for the size check to run.
  let hasAnnexed: boolean;
  try {
    remoteConfigured = await specialRemoteConfigured(absolutePath, S3_REMOTE_NAME);
    notAtRemote = await listPendingAtRemote(absolutePath, S3_REMOTE_NAME);
    hasAnnexed = notAtRemote.length > 0 || (await listAnnexedPaths(absolutePath)).size > 0;
  } catch (listError) {
    console.log(chalk.red(`Could not read the annex location log: ${errorDetail(listError)}`));
    console.log(chalk.yellow("Re-run the same command to retry."));
    return FAIL;
  }
  const needsCopy = addTargets.length > 0 || notAtRemote.length > 0;

  const untrackedCount = addTargets.length - filesToUpload.length;
  const reopenTracking = untrackedCount > 0 && isStepCompleted(progress, "tracking");
  const reopenUpload = needsCopy && isStepCompleted(progress, "s3_upload");
  if (reopenTracking) {
    clearStepCompleted(progress, "tracking");
  }
  if (reopenUpload) {
    clearStepCompleted(progress, "s3_upload");
    // Reopening s3_upload for new content must also reopen the finalize
    // steps that depend on it (Step 11 saveDatasetStep / Step 12
    // pushMetadata in commands/dataset.ts, upload/finalize.ts). Both are
    // gated by their own persisted step and stay stamped complete from
    // the PRIOR run, so without this a new file's git-annex pointer would
    // reach S3 here but never be committed or pushed -- and
    // printUploadSuccess still clears progress and reports "Upload
    // complete!" with that pointer sitting only in the working tree
    // (review finding, critical: a run interrupted between pushMetadata
    // and printUploadSuccess -- e.g. mid deployCiStep -- leaves both
    // stamped true on disk with progress never cleared).
    clearStepCompleted(progress, "dataset_save");
    clearStepCompleted(progress, "github_push");
  }
  // One combined write instead of one per reopened step.
  if (reopenTracking || reopenUpload) {
    writeUploadProgress(absolutePath, progress);
  }
  if (reopenTracking) {
    console.log(
      chalk.yellow(
        `  ${untrackedCount} data files are missing from git despite recorded progress; re-tracking them`,
      ),
    );
  }
  if (reopenUpload) {
    console.log(
      chalk.yellow(
        addTargets.length > 0
          ? `  ${addTargets.length} data file(s) still need upload despite a completed s3_upload step; resuming`
          : remoteConfigured
            ? `  ${notAtRemote.length} annexed data file(s) are not recorded at the S3 remote despite a completed s3_upload step; resuming`
            : "  The S3 remote is not set up in this repository, so nothing can be recorded there despite a completed s3_upload step; resuming and checking every annexed data file against it",
      ),
    );
  }

  // The `s3_upload` stamp means "size-checked", and it is never taken on its own word (#1934):
  // whenever the dataset has an annexed file the remote is opened, once, and the copy decision
  // runs. With nothing pending and a fresh size-check stamp for the same destination, files and
  // keys, that decision asks the remote nothing more; a stamp without one (every progress file an
  // older CLI wrote) is checked again and the remote listed. "No data files" is said only of a
  // dataset with no annexed file.
  if (needsCopy || hasAnnexed) {
    if (needsCopy) {
      // Track data files with git-annex before anything else: the add can
      // take hours on multi-TB datasets, so it must not eat into the 2h STS
      // credential window, and its own persisted step lets a resume skip it.
      // Only files still needing upload (plus any untracked stragglers found
      // above) are added -- already-copied files are annexed already, and a
      // whole-tree add re-reads every unlocked file's content (#884).
      if (addTargets.length > 0 && !isStepCompleted(progress, "tracking")) {
        const primeMinBytes = deps.primeMinBytes ?? PRIME_MIN_FILE_BYTES;
        // A large file an earlier run tracked (a run that was interrupted, or the last
        // upload, whose save leaves entries without stat data) is in the index with zero
        // stat data, and the add's check of already-indexed paths would stream it through
        // filter-process twice to learn it is unchanged.
        const primeHooks = {
          ...(deps.primeChunkPaths === undefined ? {} : { chunkPaths: deps.primeChunkPaths }),
          ...(deps.primeSpinnerStream ? { stream: deps.primeSpinnerStream } : {}),
        };
        if (
          !(await primeLargeDataFiles(
            absolutePath,
            addTargets,
            primeMinBytes,
            "before",
            primeHooks,
          ))
        ) {
          return FAIL;
        }
        spinner = ora(`Tracking ${addTargets.length} data files with git-annex...`).start();
        const addResult = await trackDataFiles(
          absolutePath,
          addTargets.map((f) => f.path),
          {
            annexJobs,
            onInactivityWarning: (idleMs) => {
              spinner = persistSpinnerWarning(spinner, trackingInactivityWarning(idleMs));
            },
          },
        );
        if (!addResult.success) {
          spinner.fail(`Failed to track data files: ${addResult.error}`);
          console.log(chalk.yellow("Re-run the same command to resume tracking."));
          return FAIL;
        }
        spinner.succeed("Data files tracked by git-annex");
        markStepCompleted(progress, "tracking");
        writeUploadProgress(absolutePath, progress);
        // `git annex add` staged each file with zero stat data, so the save's `git add -A`,
        // the first `git status` afterwards and the next upload's add would each read it
        // again. Stamped first: the files are tracked whatever this finds, and a re-run that
        // has to put the configuration back does it at the start of the upload steps.
        if (
          !(await primeLargeDataFiles(absolutePath, addTargets, primeMinBytes, "after", {
            ...primeHooks,
            ...(deps.primeOnSuspended ? { onSuspended: deps.primeOnSuspended } : {}),
          }))
        ) {
          return FAIL;
        }
      } else if (addTargets.length > 0) {
        console.log(chalk.dim("  Data files already tracked by git-annex (skipping)"));
      }
    } else if (isStepCompleted(progress, "s3_upload")) {
      console.log(
        chalk.dim("  S3 upload recorded as complete; confirming the size check at the remote"),
      );
    }

    const transferred = await transferAnnexedData({
      absolutePath,
      progress,
      addTargets,
      dataFiles,
      jobs: Number.parseInt(options.jobs, 10),
      annexJobs,
      openRemote: deps.openRemote ?? openS3Remote(absolutePath, datasetInfo, deps.testEndpoint),
    });
    if (transferred.status === "fail") {
      // A stamp an earlier run left does not outlive a run that could not confirm it.
      if (isStepCompleted(progress, "s3_upload")) {
        clearStepCompleted(progress, "s3_upload");
        writeUploadProgress(absolutePath, progress);
      }
      return FAIL;
    }
    annexedPaths = transferred.value.annexedPaths;
    expectedRemotes = transferred.value.expectedRemotes;
  } else {
    console.log(chalk.dim("No data files to upload to S3"));
  }

  markStepCompleted(progress, "s3_upload");
  writeUploadProgress(absolutePath, progress);

  return ok({ progress, annexedPaths, expectedRemotes });
}

/** What {@link copyAnnexedForPush} did. */
export type PushCopyResult =
  | {
      success: true;
      total: number;
      attempted: number;
      filesCopied: number;
      renewals: number;
      /** Files whose object a listing of the remote showed at the size the key declares. */
      sizeChecked: number;
      /** Files whose key declares no size: listed at the remote, size not checkable. */
      unsized: number;
      /** What the listings changed in the location log, in files. */
      reconciled: LogReconcile;
    }
  | {
      success: false;
      error: string;
      hint?: string;
      /**
       * Whether this run may have changed what the location log records at the remote
       * ({@link changedLocationLog}); when it did, git must not be pushed on its own.
       */
      logChanged: boolean;
      /**
       * Set when the copy itself went through and the size check is what stopped the push: a
       * verdict (`size_check_failed`) or a listing that could not be read (`unverifiable`). The
       * command must not offer to push git alone after a verdict, nor after a listing that could
       * not be read once this run changed the location log (`logChanged`): the git-annex branch
       * then records copies no size check confirmed.
       */
      kind?: "size_check_failed" | "unverifiable";
    };

/**
 * The data copy of `nemar dataset push` (#2141),
 * through the upload's renewing path instead of one `git annex copy --to <remote> .` under one
 * 2 h credential. The location log says what is pending (`listPendingAtRemote`); the pending
 * paths go out in bounded batches with the upload's lease (renewed through the same
 * `POST /datasets/:id/upload-credentials`, at most `DEFAULT_MAX_REFRESHES` times), the files
 * already recorded at the remote are judged by the listing alone, and the result is accepted
 * only when every annexed file is recorded there and a listing of the remote (`inventory`) shows
 * each key at the size it declares. A record the listing disproves is withdrawn and the file sent
 * again, once (`copyAnnexedToRemote`).
 *
 * Sizes for batching come from the annex keys, so no file is read. Cached credentials are
 * cleared before and after. Nothing here touches validation, the identifier preflight,
 * attestation, publication or the CLI version check; the command pushes git only after this
 * succeeds.
 */
export async function copyAnnexedForPush(args: {
  absolutePath: string;
  remote: string;
  jobs: number;
  lease: CredentialLease;
  renewLease: () => Promise<CredentialLease>;
  onCredentialsRenewed?: (count: number, reason: string) => void;
  onRenewRetry?: RenewRetryHandler;
  onPlan?: (plan: S3CopyPlan) => void;
  /** Smaller batch cap, so a test can watch a renewal between two batches. */
  batchMaxFiles?: number;
  /** How the remote is listed for the size check; a push has no stamp, so it lists every time. */
  inventory: ListInventory;
  /** Why `inventory` may not list the place `remote` stores to; see `copyAnnexedToRemote`. */
  checkPlace: () => Promise<string | null>;
  /** Told when the remote's listing starts (`page` 0) and after each page read. */
  onListing?: (files: number, page: number) => void;
  /** Named in the advice of a failed size check. */
  datasetId?: string;
}): Promise<PushCopyResult> {
  let keys: Map<string, string>;
  try {
    keys = await listAnnexedKeys(args.absolutePath);
  } catch (error) {
    return {
      success: false,
      error: `Could not list annexed files: ${errorDetail(error)}`,
      logChanged: false,
    };
  }
  const dataFiles: Array<{ path: string; size: number }> = [];
  for (const [path, key] of keys) {
    const size = annexKeyFieldSize(key);
    if (size !== null) dataFiles.push({ path, size });
  }
  let renewals = 0;
  await clearAnnexCredentials(args.absolutePath);
  let outcome: S3CopyOutcome;
  try {
    outcome = await copyAnnexedToRemote({
      absolutePath: args.absolutePath,
      remote: args.remote,
      addTargets: [],
      dataFiles,
      jobs: args.jobs,
      credentials: args.lease.credentials,
      lease: args.lease,
      renewLease: args.renewLease,
      datasetId: args.datasetId,
      batchMaxFiles: args.batchMaxFiles,
      onCredentialsRenewed: (count, reason) => {
        renewals = count;
        args.onCredentialsRenewed?.(count, reason);
      },
      onRenewRetry: args.onRenewRetry,
      onPlan: args.onPlan,
      inventory: args.inventory,
      checkPlace: args.checkPlace,
      onListing: args.onListing,
    });
  } finally {
    await clearAnnexCredentials(args.absolutePath);
  }
  switch (outcome.status) {
    case "ok":
      return {
        success: true,
        total: outcome.total,
        attempted: outcome.attempted,
        filesCopied: outcome.confirmed,
        renewals,
        sizeChecked: outcome.sizeCheck.checked,
        unsized: outcome.sizeCheck.unsized,
        reconciled: outcome.reconciled,
      };
    case "size_check_failed":
      return {
        success: false,
        error: `${sizeCheckFailureHeadline(outcome)}:\n${describeSizeCheckFailure(outcome).join("\n")}`,
        hint: [
          ...describeLogChanges(outcome.changes, args.remote),
          ...sizeCheckFailureAdvice(outcome, args.datasetId),
        ].join(" "),
        logChanged: true,
        kind: "size_check_failed",
      };
    case "unverifiable":
      return {
        success: false,
        error: `Could not verify the copy: ${outcome.error}`,
        hint: `${describeLogAfterUnverified(outcome.changes, args.remote)} Re-run the same command to retry.`,
        // What the run changed before it could not verify: nothing when the listing was refused
        // before any copy (a remote that stores elsewhere), and true whenever it is not known.
        logChanged: changedLocationLog(outcome.changes),
        kind: "unverifiable",
      };
    case "copy_failed":
      return {
        success: false,
        error: outcome.error,
        hint: [
          ...describeLogChanges(outcome.changes, args.remote),
          "Re-run the same command to retry.",
        ].join(" "),
        logChanged: changedLocationLog(outcome.changes),
      };
    case "incomplete": {
      const shown = previewPaths(outcome.missing).join("\n");
      const withdrawnNote = describeLogChanges(outcome.changes, args.remote, { getHint: false })
        .map((line) => `${line} `)
        .join("");
      const lost = outcome.lostAtRemote.length;
      const hint =
        withdrawnNote +
        (lost > 0 ? `${describeLostAtRemote(lost, args.remote)} ` : "") +
        (outcome.notLocal.length > 0
          ? `${missingWithoutContent(outcome.notLocal.length, outcome.notLocalKnown)} no content in this repository; ${lost > 0 ? "get the content from another copy of the dataset" : `fetch ${outcome.notLocal.length === 1 ? "it" : "them"}`} with \`git annex get --not --in ${args.remote}\`, then re-run.`
          : "Re-run the same command to resume copying.");
      return {
        success: false,
        error: `${outcome.missing.length} of ${outcome.total} annexed files are not recorded at ${args.remote}:\n${shown}`,
        hint,
        logChanged: changedLocationLog(outcome.changes),
      };
    }
    case "blocked":
      // Not reachable from here: `blocked` names add targets git-annex declined, and a push
      // passes none (`addTargets: []`). Kept so the switch covers every outcome.
      return {
        success: false,
        error: "git-annex declined some data files (not annexed)",
        logChanged: false,
      };
    default:
      // `unreadable`: the location log could not be read, so nothing was changed in it.
      return {
        success: false,
        error: outcome.error,
        hint: "Re-run the same command to retry.",
        logChanged: false,
      };
  }
}
