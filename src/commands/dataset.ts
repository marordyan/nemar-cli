/**
 * Dataset management commands for NEMAR CLI
 *
 * Commands:
 * - nemar dataset validate        - Validate BIDS dataset locally
 * - nemar dataset screen          - Screen a dataset for identifying information, on this machine
 * - nemar dataset upload          - Upload dataset to NEMAR
 * - nemar dataset download        - Download dataset from NEMAR
 * - nemar dataset status          - Check dataset status
 * - nemar dataset list            - List user's datasets
 * - nemar dataset release         - Create version bump PR
 * - nemar dataset update          - Update dataset via PR
 * - nemar dataset request-access  - Request access to a dataset
 * - nemar dataset invite          - Invite user as collaborator
 * - nemar dataset approve         - Approve an access request (also dataset access approve)
 * - nemar dataset collaborator-access - Change a collaborator's tier
 * - nemar dataset collaborators   - List dataset collaborators
 * - nemar dataset uninvite        - Remove a collaborator
 * - nemar dataset invitations     - List and accept your GitHub invitations
 * - nemar dataset commit          - Stage and commit changes
 * - nemar dataset save            - Stage and commit changes (alias for commit)
 * - nemar dataset push            - Push commits and data to remotes
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { spawn } from "bun";
import chalk from "chalk";
import { Argument, Command, Option } from "commander";
import inquirer from "inquirer";
import ora from "ora";
import { upstreamSourceDerivedLine } from "../../shared/attestation-upstream.js";
import { formatBytesCli } from "../../shared/bytes.js";
import { accountCopy, fillCopy } from "../../shared/contract/account-copy.js";
import {
  COLLABORATOR_ACCESS,
  COLLABORATOR_ATTESTATION_VERSION,
  type CollaboratorAccess,
  type CollaboratorGrantDecision,
} from "../../shared/contract/collaborators.js";
import {
  describeSandboxGap,
  describeUncheckedSandboxGap,
} from "../../shared/contract/profile-gaps.js";
import { toBareVersion } from "../../shared/contract/version.js";
import { datasetLandingUrl } from "../../shared/datacite-constants.js";
import {
  PREFLIGHT_ACKNOWLEDGEABLE,
  publicationRequestNotice,
} from "../../shared/identifier-screen-report.js";
import {
  LICENSE_MATCHER_VERSION,
  reproduceCommands,
  scancodeRequirementsUrl,
  shellQuote,
} from "../../shared/license-file.js";
import {
  DEFAULT_BASES,
  type LineageInputs,
  type RegistryBases,
  SOURCE_STATUS_COPY,
  lineageExitCode,
  lineageLines,
  readLineageInputs,
  resolveLicenseLineage,
} from "../../shared/license-lineage.js";
import {
  LICENSE_EVIDENCE_CLOSED_LINE,
  LICENSE_EVIDENCE_EXIT_CODE,
  LICENSE_EVIDENCE_NEEDED,
  licenseEvidenceRefusalHeadline,
} from "../../shared/license-permission.js";
import { LICENSE_TIERS } from "../../shared/license-tiers.js";
import {
  MODALITY_FILTER_CLI_HELP,
  MODALITY_VOCABULARY_NOTE,
} from "../../shared/modality-filter.js";
import { isOneOf } from "../../shared/pr-review.js";
import { REASONS, REASON_CODES } from "../../shared/publication-review.js";
import { stepsForRelease } from "../../shared/publication-steps.js";
import { RangeParseError } from "../../shared/range.js";
import { README_CANDIDATES } from "../../shared/readme-candidates.js";
import {
  RESUBMISSION_NOTE_CANCELLED,
  RESUBMISSION_NOTE_FLAGS_EXCLUSIVE,
  RESUBMISSION_NOTE_NOT_CONFIRMED,
  RESUBMISSION_NOTE_NOT_REQUESTED,
  RESUBMISSION_NOTE_OFFER,
  RESUBMISSION_NOTE_RECORDED,
  RESUBMISSION_NOTE_REFUSAL_SENTENCES,
  readResubmissionNote,
  resubmissionNoteFileUnreadable,
  resubmissionPrompt,
} from "../../shared/resubmission-note.js";
import { StorageLocationError } from "../../shared/storage-location.js";
import {
  failMessage,
  isAnswered,
  isBoundedDatasetId,
  refuseNonPathStep,
} from "../lib/admin-command.js";
import { addCi } from "../lib/api/admin.js";
import { getCurrentUser } from "../lib/api/auth.js";
import {
  type ObjectsPlace,
  askObjectsPlace,
  requestDownloadCredentials,
  requestUploadCredentials,
} from "../lib/api/data.js";
import {
  type Collaborator,
  type Dataset,
  type DatasetSearchResult,
  type DatasetsListResponse,
  type NemarMetadataPayload,
  ORCID_REGEX,
  approveAccessRequest,
  changeCollaboratorAccess,
  createDataset,
  denyAccessRequest,
  getDataset,
  getManifest,
  getUserCiStatus,
  getVersionHistory,
  inviteCollaborator,
  listAccessRequests,
  listCollaborators,
  listDatasets,
  listManifestVersions,
  removeCollaborator,
  requestDatasetAccess,
  resolveSourceId,
  searchDatasets,
} from "../lib/api/datasets.js";
import { ApiError, errorDetail, isRouteNotFound } from "../lib/api/errors.js";
import {
  getPublishStatus,
  requestPublication,
  resendPublishNotification,
  withdrawPublishRequest,
} from "../lib/api/publish.js";
import { type DepositAttestation, resolveAttestation } from "../lib/attestation.js";
import { isAwsCliAvailable } from "../lib/aws-cli.js";
import { isCiEnvironment } from "../lib/aws-credential-source.js";
import { type BidsFilterResult, buildBidsFilterArgs, chooseGetFilter } from "../lib/bids-filter.js";
import {
  type BidsValidationResult,
  VALIDATOR_ERRORS_FOUND_EXIT,
  VALIDATOR_VERSION,
  addValidatorVersionToReport,
  checkDenoInstalled,
  formatValidationResult,
  getValidatorVersion,
  isValidatorCacheStale,
  reportFileFromArgs,
  runBidsValidatorDirect,
  updateValidatorCache,
  validateBidsDataset,
  withValidatorVersion,
} from "../lib/bids-validator.js";
import {
  printNoVerifyMismatches,
  printNoVerifyNotice,
  printPartialRetrieval,
  requireAuth,
} from "../lib/cli-output.js";
import { triggerOpportunisticRefresh } from "../lib/completion/refresh.js";
import { getConfig, isAuthenticated } from "../lib/config.js";
import {
  type ConfirmOptions,
  NO_DESCRIPTION,
  NO_OPTION,
  YES_DESCRIPTION,
  YES_OPTION,
  confirm,
} from "../lib/confirm.js";
import {
  CredentialHelperError,
  type DataHostLookup,
  cloneFromDataHost,
  credentialHelperCommand,
  declaresNemarRemote,
  detectDataHostClone,
  findDatasetOnDataHosts,
  specialRemoteOnPath,
} from "../lib/data-host-clone.js";
import {
  type VettedOrigin,
  allowedDataHosts,
  isDataHostDatasetId,
  rejectedDataHostEntries,
  vetDataHostOrigin,
} from "../lib/data-hosts.js";
import {
  type LocalDatasetConfig,
  readLocalConfig,
  updateLastUpload,
  writeLocalConfig,
} from "../lib/dataset-config.js";
import { markLocalOnly, runDatasetScreen } from "../lib/dataset-screen.js";
import { markReportedExit, markUsageExit, unmarkReportedExit } from "../lib/debug-log.js";
import {
  FacetEnumCliError,
  RANGE_FORMS_HELP,
  addFacetOptions,
  buildFacetParams,
  formatExcludedUnknownNote,
} from "../lib/facet-options.js";
import {
  PROTECTED_BRANCH_REJECTION,
  cloneDataset,
  pushAnnexBranchToGitHub,
  pushBranch,
  pushToGitHub,
  saveDataset,
} from "../lib/git-annex/clone-push.js";
import {
  acceptGitHubInvitation,
  configureGitHubRemote,
  listDatasetInvitations,
  verifyGitHubAuth,
} from "../lib/git-annex/github.js";
import {
  configureLargefiles,
  ensureGitAnnexInitialized,
  gitAnnexAdd,
  initDataset,
  isGitAnnexDataset,
} from "../lib/git-annex/init.js";
import { checkDownloadPrerequisites, checkPrerequisites } from "../lib/git-annex/prereq.js";
import {
  type ExpectedRemotes,
  expectedFromS3Config,
  listedPlaceProblem,
  placeProblemAfterFetch,
  verifyExpectedRemotes,
} from "../lib/git-annex/remote-verify.js";
import {
  detectImportMarker,
  ensureLocalMainBranch,
  getCurrentBranch,
  getDatasetIdFromRemote,
  getLocalDatasetInfo,
  gitFetchOrigin,
  gitMergeFastForward,
  isWorkingTreeDirty,
  readLocalDatasetVersion,
  readRemoteHeadDatasetVersion,
  resolveUpstreamRef,
} from "../lib/git-annex/repo-state.js";
import {
  type S3Credentials,
  awsCredentialEnv,
  clearAnnexCredentials,
  configureS3Remote,
  enableS3Remote,
  getAnnexS3Remotes,
  loopbackTestEndpoint,
  selectAnnexS3Remote,
  toS3Credentials,
} from "../lib/git-annex/s3-remote.js";
import {
  collectFileManifest,
  copyToAnnexRemote,
  countPendingDownload,
  dropFiles,
  dropUnusedAnnexObjects,
  getDatasetData,
} from "../lib/git-annex/transfer.js";
import { invokedAs } from "../lib/help.js";
import {
  type DataPlaneManifestEntry,
  DataPlaneUnavailableError,
  MAX_CONCURRENCY,
  downloadEntries,
  fetchManifest,
  fetchVersions,
  inspectOutputDir,
  printSnapshotCaveat,
  selectEntries,
  writeFailureList,
  writeSnapshotStamp,
} from "../lib/http-download.js";
import { identifierScreenLines } from "../lib/identifier-screen-display.js";
import { writeJson, writeJsonText } from "../lib/json-output.js";
import {
  detectLicense,
  ensureLicenseFile,
  isResearchCompatible,
  promptForLicense,
  updateLicenseInDescription,
} from "../lib/license.js";
import { diffManifests } from "../lib/manifest-diff.js";
import {
  downloadWithAwsCli,
  downloadWithHttps,
  isOpenNeuroDatasetId,
  listOpenNeuroObjects,
  openNeuroDatasetExists,
} from "../lib/openneuro.js";
import {
  type ChangedFile,
  type TextKind,
  buildReleaseTitle,
  buildUpdateBody,
  buildUpdateTitle,
  cleanPrText,
  describeChangelogWrite,
  describeSentTitleProblem,
  describeTextProblem,
  describeUnopenedPullRequest,
  findSentTitleProblem,
  findTextProblem,
  inspectChangelog,
  localIsoDate,
  parsePorcelainPaths,
  parseStagedChanges,
  writeChangelogEntry,
} from "../lib/pr-text.js";
import { checkPrerequisitesForCommand } from "../lib/prerequisites.js";
import { DownloadProgressTracker } from "../lib/progress.js";
import { promotionAmounts } from "../lib/promotion-progress.js";
import { promptForProvenance } from "../lib/provenance.js";
import {
  ciPendingHeadline,
  ciPendingHint,
  ciUrlOf,
  isCiPendingBlock,
  isCiPendingReason,
} from "../lib/publish-pending.js";
import { renderSnippetLine, truncateTokenList } from "../lib/render/snippet.js";
import { resolveSandboxCompletion } from "../lib/sandbox-status.js";
import { bumpVersion, isValidStableVersion, parseVersion } from "../lib/semver.js";
import { plain } from "../lib/terminal-text.js";
import { clip } from "../lib/terminal-text.js";
import { theme } from "../lib/theme.js";
import type { UploadProgress } from "../lib/upload-progress.js";
import {
  clearUploadProgress,
  getFilesNeedingUpload,
  getProgressSummary,
  initUploadProgress,
  isStepCompleted,
  markFileUploaded,
  markStepCompleted,
  readUploadProgress,
  writeUploadProgress,
} from "../lib/upload-progress.js";
import { runDataSteps } from "../lib/upload/data-steps.js";
import { applyUploadDates, planUploadDates } from "../lib/upload/date-normalization.js";
import {
  analyzeDataset,
  collectAuthorOrcids,
  collectProvenance,
  resolveLicenseStep,
} from "../lib/upload/enrich.js";
import { deployCiStep, printUploadSuccess, pushMetadata } from "../lib/upload/finalize.js";
import {
  ACKNOWLEDGE_FLAG,
  ACKNOWLEDGE_WORDS,
  collectAcknowledgment,
  identifierPreflightStep,
  recheckIdentifierPreflight,
} from "../lib/upload/identifier-preflight.js";
import { integrateRemoteBeforeValidationStep } from "../lib/upload/integrate-remote.js";
import {
  computeFilesToUpload,
  prepareUploadProgress,
  reconcileProgressWithDataset,
  showUploadPlan,
} from "../lib/upload/plan.js";
import {
  checkUploadAccessStep,
  checkUploadPrerequisites,
  validateBidsStep,
  verifyGhCli,
} from "../lib/upload/preflight.js";
import { s3Inventory } from "../lib/upload/remote-inventory.js";
import {
  credentialsReceivedLine,
  isTransientRenewError,
  leaseFromResponse,
  renewRetryLine,
  renewedLeaseFor,
} from "../lib/upload/s3-copy-session.js";
import {
  DEFAULT_UPLOAD_ANNEX_JOBS,
  UNSIZED_REASON,
  acceptRepoInvitation,
  configureRemotes,
  copyAnnexedForPush,
  createOrResumeDataset,
  formatReconcile,
  initializeAnnexDataset,
  listUnsentHere,
} from "../lib/upload/transfer.js";
import { requireUserDatasetArgs } from "../lib/user-dataset-args.js";
import { isMirror, refuseMirrorMajor } from "../lib/version-policy.js";
import { version as cliVersion } from "../lib/version.js";
import { runZarrDownloadCommand } from "../lib/zarr-download/command.js";

/**
 * What to call a failed dataset lookup.
 *
 * Only a real 404 is "not found". Everything else -- a connection failure, a 500, a
 * 401 -- is a request that produced no answer about the dataset, and reporting it as
 * absence is the CLI inventing a fact. A 403 is named separately because "no access"
 * and "does not exist" are different things to the person reading it, and the backend
 * deliberately distinguishes them.
 */
export function datasetLookupFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.statusCode === 404) return "Dataset not found";
    if (error.statusCode === 403) return "Dataset not accessible";
    return `Could not read the dataset (HTTP ${error.statusCode})`;
  }
  return "Could not reach the backend";
}

export const datasetCommand = new Command("dataset").description("Dataset management").addHelpText(
  "after",
  `
Description:
  Manage BIDS datasets on NEMAR. Upload, download, validate, and version
  neurophysiology datasets in Brain Imaging Data Structure (BIDS) format.

Prerequisites:
  - git-annex (for upload/download)
  - Deno runtime (for BIDS validation)
  - NEMAR account (for upload)

Workflows:
  New dataset:          nemar dataset upload <path>
  Edit (private):       nemar dataset commit -> nemar dataset push
  Edit (public):        nemar dataset update
  New version:          nemar dataset release
  Download (one-shot):  nemar dataset download <id>            (clone + fetch data)
  Download (lazy):      nemar dataset clone <id>               (clone only, then 'cd' in)
                        nemar dataset get [paths]              (fetch data later)
  Request publication:  nemar dataset publish request <id>

Note:
  'download' runs OUTSIDE a dataset directory and clones + fetches in one step.
  'get' runs INSIDE an already-cloned dataset directory and only fetches data.
  For NEMAR datasets (nm/on prefix), both default-skip content under stimuli/
  and derivatives/ (large folders); pass --stimuli or --derivatives to include
  them. OpenNeuro datasets (ds prefix) ignore these flags and download the
  full tree.

Examples:
  $ nemar dataset validate ./my-dataset          # Validate locally
  $ nemar dataset upload ./my-dataset            # Upload to NEMAR
  $ nemar dataset download nm000104              # Download (skips stimuli/derivatives)
  $ nemar dataset download nm000104 --stimuli    # Also fetch stimuli/
  $ nemar dataset get --derivatives              # Fetch derivatives/ in a clone
  $ nemar dataset list --mine                    # List your datasets
  $ nemar dataset status nm000104                # Check dataset status
  $ nemar dataset request-access nm000104        # Request collaborator access
  $ nemar dataset invite johndoe nm000104        # Invite user as collaborator

Learn More:
  https://nemar-cli.pages.dev/commands/dataset/`,
);

// Validate command
datasetCommand
  .command("validate")
  .description("Validate a BIDS dataset using the official BIDS validator (requires Deno)")
  .argument("[path]", "Path to BIDS dataset directory", ".")
  .option("--ignore-warnings", "Only report errors, not warnings")
  .option("-c, --config <file>", "Validation config file (.bidsvalidatorrc)")
  .option("-r, --recursive", "Validate derivatives subdirectories")
  .option("--prune", "Skip sourcedata and derivatives for faster validation")
  .option("-v, --verbose", "Show verbose output")
  .option("--json", "Output results as JSON (for scripting)")
  .option("--version-info", "Show BIDS validator version info")
  .option("--update", "Force update the BIDS validator to the latest version")
  .allowUnknownOption()
  .addHelpText(
    "after",
    `
  Extra flags after known options are passed through to the BIDS validator.
  See all validator flags: deno run jsr:@bids/validator --help

  Examples:
    $ nemar dataset validate                            # Validate current directory
    $ nemar dataset validate ./ds --prune               # Skip derivatives
    $ nemar dataset validate ./ds --json > out.json     # JSON for scripting
    $ nemar dataset validate ./ds --ignoreNiftiHeaders  # Pass-through flag
    $ nemar dataset validate ./ds --max-rows 0           # Headers only`,
  )
  .action(async (datasetPath, options, command: Command) => {
    // Handle --update: force-refresh the validator cache
    if (options.update) {
      const deno = await checkDenoInstalled();
      if (!deno.installed) {
        console.log(chalk.red("Deno is not installed"));
        console.log("Install Deno: https://deno.com");
        process.exit(1);
      }

      const oldVersion = await getValidatorVersion();
      const spinner = ora("Updating BIDS validator to latest version...").start();
      const newVersion = await updateValidatorCache();

      if (!newVersion) {
        spinner.fail("Failed to update BIDS validator");
        process.exit(1);
      }

      if (oldVersion && oldVersion !== newVersion) {
        spinner.succeed(`BIDS validator updated: ${oldVersion} -> ${newVersion}`);
      } else {
        spinner.succeed(`BIDS validator is up to date (v${newVersion})`);
      }

      // If no dataset path given, just update and exit
      if (!datasetPath || datasetPath === ".") {
        const cwd = process.cwd();
        if (!existsSync(resolve(cwd, "dataset_description.json"))) {
          return;
        }
      }
    }

    // Show version info if requested
    if (options.versionInfo) {
      const deno = await checkDenoInstalled();
      if (!deno.installed) {
        console.log(chalk.red("Deno is not installed"));
        console.log("Install Deno: https://deno.com");
        process.exit(1);
      }

      const stale = isValidatorCacheStale();
      const version = await getValidatorVersion();
      console.log(
        `BIDS Validator: ${version || "unknown"}${stale ? chalk.yellow(" (cache may be stale, run --update to refresh)") : ""}`,
      );
      console.log(`Deno: ${deno.version || "unknown"}`);
      return;
    }

    // Path is required unless --version-info
    if (!datasetPath) {
      console.log(chalk.red("Error: Missing required argument: path"));
      console.log("Usage: nemar dataset validate <path>");
      process.exit(1);
    }

    // Check Deno is installed
    const deno = await checkDenoInstalled();
    if (!deno.installed) {
      console.log(chalk.red("Error: Deno is required for BIDS validation"));
      console.log();
      console.log("The BIDS validator runs on Deno runtime.");
      console.log("Install Deno with one of these commands:");
      console.log();
      console.log(chalk.cyan("  # macOS/Linux (curl)"));
      console.log("  curl -fsSL https://deno.land/install.sh | sh");
      console.log();
      console.log(chalk.cyan("  # macOS (Homebrew)"));
      console.log("  brew install deno");
      console.log();
      console.log(chalk.cyan("  # Windows (PowerShell)"));
      console.log("  irm https://deno.land/install.ps1 | iex");
      console.log();
      console.log("Learn more: https://docs.deno.com/runtime/getting_started/installation/");
      process.exit(1);
    }

    // Auto-refresh stale cache (>7 days old)
    const forceReload = !!options.update;
    if (!forceReload && isValidatorCacheStale()) {
      const refreshSpinner = ora("Checking for BIDS validator updates...").start();
      const newVersion = await updateValidatorCache();
      if (newVersion) {
        refreshSpinner.succeed(`BIDS validator updated to v${newVersion}`);
      } else {
        refreshSpinner.info("Could not check for validator updates, using cached version");
      }
    }

    // Resolve and check path
    const absolutePath = resolve(datasetPath);
    if (!existsSync(absolutePath)) {
      console.log(chalk.red(`Error: Path does not exist: ${absolutePath}`));
      process.exit(1);
    }

    // Check for dataset_description.json
    const descPath = resolve(absolutePath, "dataset_description.json");
    if (!existsSync(descPath)) {
      console.log(chalk.red("Error: Not a valid BIDS dataset"));
      console.log("Missing required file: dataset_description.json");
      console.log(`Path: ${absolutePath}`);
      process.exit(1);
    }

    // Collect extra args (unknown flags passed through to bids-validator)
    const extraArgs = collectPassthroughArgs();
    // With --outfile the validator writes its report to that file and prints nothing to stdout.
    const reportFile = reportFileFromArgs(extraArgs);

    // Run validation with spinner, then show native output
    const spinner = ora("Validating BIDS dataset...").start();

    try {
      const { stdout, stderr, exitCode } = await runBidsValidatorDirect(absolutePath, {
        config: options.config,
        ignoreWarnings: options.ignoreWarnings,
        recursive: options.recursive,
        prune: options.prune,
        // Either `validate -v` (its own) or `nemar --verbose dataset validate` (the root's, #1220).
        verbose: command.optsWithGlobals().verbose === true,
        json: options.json,
        extraArgs,
        forceReload,
      });

      // No output + non-zero exit = real failure (e.g. deno error). A run that writes its report
      // to a file has no stdout by design, so there exit 16 means errors found, not a failure.
      const errorsFoundInFile =
        reportFile !== undefined && exitCode === VALIDATOR_ERRORS_FOUND_EXIT;
      if (!stdout.trim() && exitCode !== 0 && !errorsFoundInFile) {
        spinner.fail("Validation failed");
        if (stderr.trim()) {
          const relevantStderr = stderr
            .split("\n")
            .filter((l) => !l.includes("Ignored build scripts"))
            .join("\n")
            .trim();
          if (relevantStderr) {
            console.error(relevantStderr);
          }
        }
        process.exit(1);
      }

      // 0 means valid and 16 means the validator found errors. Any other exit is a failed run: its
      // own output (usage text, a crash) is shown instead of a report.
      if (exitCode !== 0 && exitCode !== VALIDATOR_ERRORS_FOUND_EXIT) {
        spinner.fail("Validation failed");
        console.error(
          stderr.trim() || stdout.trim() || `BIDS validator exited with code ${exitCode}`,
        );
        process.exit(exitCode);
      }

      // The report went to a file, so name the release in that file too.
      if (reportFile) {
        addValidatorVersionToReport(resolve(reportFile), Boolean(options.json));
      }

      spinner.succeed("Validation complete");

      if (options.json) {
        if (!reportFile) {
          await writeJsonText(`${withValidatorVersion(stdout)}\n`);
        } else if (stdout.trim()) {
          // The report is in the file, so stdout is empty by design; pass on anything else as it is.
          await writeJsonText(`${stdout}\n`);
        }
      } else {
        if (stdout.trim()) {
          console.log(stdout);
        }
        console.log(`Validator: @bids/validator ${VALIDATOR_VERSION}`);
      }

      process.exit(exitCode);
    } catch (error) {
      spinner.fail("Validation failed");
      // stderr, so stdout carries a report or nothing: a --json consumer never reads an error as one.
      console.error(chalk.red((error as Error).message));
      process.exit(1);
    }
  });

/**
 * Extract unknown/passthrough args from process.argv for the validate command.
 * Commander.js's .allowUnknownOption() prevents errors but doesn't parse them.
 */
function collectPassthroughArgs(): string[] {
  const knownFlags = new Set([
    "--ignore-warnings",
    "--config",
    "-c",
    "--recursive",
    "-r",
    "--prune",
    "--verbose",
    "-v",
    "--json",
    "--version-info",
    "--help",
    "-h",
  ]);

  const extra: string[] = [];
  const commandIndex = process.argv.indexOf("validate");
  if (commandIndex < 0) return extra;

  const rawArgs = process.argv.slice(commandIndex + 1);
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];

    // Skip the dataset path argument (first non-flag arg)
    if (!arg.startsWith("-")) continue;

    // Skip known flags
    if (knownFlags.has(arg)) {
      // If it's --config / -c, skip the next arg too (its value)
      if (arg === "--config" || arg === "-c") i++;
      continue;
    }

    // Pass through unknown flags and their values
    extra.push(arg);
    // If next arg looks like a value (not a flag), include it
    if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
      extra.push(rawArgs[i + 1]);
      i++;
    }
  }

  return extra;
}

// Upload command. Built by a factory rather than attached inline because
// `nemar upload` registers a SECOND instance of it at the root (a Command
// belongs to exactly one parent), and the two must not drift.
export function createUploadCommand(): Command {
  return new Command("upload")
    .description("Upload a BIDS dataset to NEMAR")
    .argument("<path>", "Path to BIDS dataset directory")
    .option("-n, --name <name>", "Dataset name (defaults to BIDS Name, then directory name)")
    .option("-d, --description <desc>", "Dataset description")
    .option("--skip-validation", "Skip BIDS validation (not recommended)")
    .option("--skip-orcid", "Skip co-author ORCID collection")
    .option("--dry-run", "Show what would be uploaded without doing it")
    .option("-j, --jobs <number>", "Parallel S3 copy streams", "4")
    .option(
      "--annex-jobs <number>",
      "Parallel local git-annex add workers",
      String(DEFAULT_UPLOAD_ANNEX_JOBS),
    )
    .option(YES_OPTION, YES_DESCRIPTION)
    .option("--restart", "Clear upload progress and re-upload all files")
    .option("--no", NO_DESCRIPTION) // Long form only; -n conflicts with --name
    .option("--deposit-type <type>", "Attestation: 'owner' or 'redistribution' (non-interactive)")
    .option("--key-status <status>", "Attestation: re-identification key 'destroyed' or 'retained'")
    .option(
      "--confirm-deidentified",
      "Attestation: confirm the dataset contains no identifiable personal information",
    )
    .option(
      "--affirm-no-duplicate",
      "Attestation (redistribution only): affirm the dataset is not already archived in BIDS format",
    )
    .option(
      "--upstream-source <ref>",
      "Attestation (redistribution only): upstream release URL or accession",
    )
    .option(
      "--dataset-id <id>",
      "Name the dataset id instead of being allocated one (admin, non-production, reserved fixture band only)",
    )
    .addOption(
      new Option(
        `${ACKNOWLEDGE_FLAG} <verdicts>`,
        `Upload despite what the identifier preflight found, naming every condition it reports (non-interactive; recorded; repeatable or comma-separated: ${ACKNOWLEDGE_WORDS.join(", ")}). Direct identifiers cannot be acknowledged`,
      ).argParser(collectAcknowledgment),
    )
    .addHelpText(
      "after",
      ({ command }) => `
Description:
  Upload a BIDS dataset to NEMAR. The dataset will be validated, assigned
  a unique ID (nm000XXX), and stored on GitHub (metadata) and S3 (data files).

Requirements:
  - NEMAR account (nemar auth login)
  - git-annex installed
  - GitHub CLI authenticated (gh auth login)

Process:
  1. Screens the files for identifiers on this machine, before anything is sent
  2. Validates BIDS format (unless --skip-validation)
  3. Creates GitHub repository for metadata
  4. Tracks files locally with git-annex, then copies them to S3 in parallel
  5. Enables PR-based versioning workflow

Identifier preflight:
  Every EDF/BDF header (256 bytes each), the participants and scans tables,
  and non-BIDS JSON and small text files are read locally and checked by the
  scanner NEMAR's publication screen uses. Only kinds and counts are printed.
  - Direct identifiers (names, birth dates, record numbers): the upload is
    refused. There is no override.
  - A lesser finding, an incomplete read, or recordings in a format the
    scanner cannot read: the upload needs your acknowledgment, at the prompt
    or with ${ACKNOWLEDGE_FLAG} naming every condition the
    preflight reports (for example review,unchecked). --yes does not count.
  The dataset is screened again right before anything is sent, and the
  verdict is recorded with your deposit attestation. NEMAR screens the
  dataset again when you request publication.

Note:
  Local tracking workers and S3 copy streams are separate. --annex-jobs
  controls git-annex add (default: 4); -j/--jobs controls S3 copies (default: 4).

  This command is for initial dataset creation only. To update an
  existing dataset, use 'nemar dataset commit' + 'nemar dataset push'
  (private) or 'nemar dataset update' (public).

Examples:
  $ ${invokedAs(command)} ./my-eeg-dataset
  $ ${invokedAs(command)} ./ds -n "My EEG Study" -d "64-channel EEG data"
  $ ${invokedAs(command)} ./ds --dry-run        # Preview without uploading
  $ ${invokedAs(command)} ./ds -j 16            # More parallel S3 copy streams
  $ ${invokedAs(command)} ./ds --annex-jobs 8   # More local git-annex add workers
  $ ${invokedAs(command)} ./ds --dataset-id nm099998   # Standing fixture (admin, staging)`,
    )
    .action(async (datasetPath, options) => {
      const jobsValue = String(options.jobs);
      const jobs = Number.parseInt(jobsValue, 10);
      if (!/^\d+$/.test(jobsValue) || !Number.isSafeInteger(jobs) || jobs < 1) {
        console.log(chalk.red(`Error: --jobs must be a positive integer (got "${options.jobs}").`));
        process.exit(1);
      }

      const annexJobs = Number(options.annexJobs);
      if (!Number.isSafeInteger(annexJobs) || annexJobs < 1) {
        console.log(
          chalk.red(`Error: --annex-jobs must be a positive integer (got "${options.annexJobs}").`),
        );
        process.exit(1);
      }

      // Get config for GitHub username
      const config = getConfig();

      // Step 1: Check authentication
      requireAuth();

      // Step 1b: Check sandbox training. CLI-only, and stated in the one sentence
      // every other gap is stated in (#1268, ADR 0045) -- see describeSandboxGap.
      //
      // The local flag is a CACHE, not the record (#1274): it is empty on a
      // fresh install, on a second machine and after a config reset, and reading
      // it as a definitive "no" told people who had trained to train again. A
      // miss asks the backend, which owns the fact.
      const sandbox = await resolveSandboxCompletion();
      if (sandbox.status === "not_completed") {
        console.log(chalk.yellow(describeSandboxGap()));
        console.log();
        console.log("It verifies your setup and familiarizes you with the workflow.");
        process.exit(1);
      }
      if (sandbox.status === "unknown") {
        // Still a stop -- unconfirmed is not confirmed, and the upload needs the
        // setup training verifies -- but the advice is to re-check rather than
        // to re-train, which is the wrong first move for an account that has
        // already done it. (The upload-access step below fails OPEN because a
        // grant it cannot read is one the SERVER will still enforce; nothing
        // enforces sandbox training but this gate, so it fails closed.)
        console.log(chalk.yellow(describeUncheckedSandboxGap()));
        console.log(chalk.dim(`  ${sandbox.reason}`));
        console.log();
        process.exit(1);
      }

      // Step 1c: Upload access, before anything expensive runs. A missing grant
      // is a hard stop for a real upload; --dry-run continues, since it uploads
      // nothing and the plan is what the user asked to see.
      if ((await checkUploadAccessStep({ dryRun: options.dryRun })).status === "fail") {
        process.exit(1);
      }

      // Resolve path
      const absolutePath = resolve(datasetPath);
      if (!existsSync(absolutePath)) {
        console.log(chalk.red(`Error: Path does not exist: ${absolutePath}`));
        process.exit(1);
      }

      // #2140: a dataset that already exists has its remote main integrated
      // first (git annex merge, clean stop on conflict), so the identifier preflight and the
      // validation below read the tree that will be pushed. Every gate still runs after it.
      if ((await integrateRemoteBeforeValidationStep(absolutePath, options)).status === "fail") {
        process.exit(1);
      }

      // Identifier preflight, between steps 1c and 1d (epic #1610 phase 3, ADR 0087). Local,
      // and BEFORE every step that sends dataset content: the co-author ORCID step (4b) reads
      // names out of dataset_description.json, and the create call (6) carries every data
      // file's path. A refusal, or a verdict nobody acknowledged, stops here with nothing sent.
      //
      // The acquisition dates the upload will set to 1 January (ADR 0091) are planned first and
      // only read, so the preflight screens the files as they will be sent; nothing changes until
      // the final confirmation below.
      const datePlan = await planUploadDates(absolutePath);
      const preflight = await identifierPreflightStep(absolutePath, options, undefined, datePlan);
      if (preflight.status === "fail") process.exit(1);
      const identifierPreflight = preflight.value;

      // Step 1d: Check required tools
      await checkPrerequisitesForCommand("upload");

      // Step 2: Check prerequisites
      if ((await checkUploadPrerequisites()).status === "fail") process.exit(1);

      // Step 2b: Verify gh CLI authentication
      if ((await verifyGhCli(config)).status === "fail") process.exit(1);

      // Step 3: BIDS Validation (unless skipped)
      if ((await validateBidsStep(absolutePath, options)).status === "fail") process.exit(1);

      // Step 4: Collect file manifest and show upload plan
      const { datasetName, manifest, bidsDescription } = await analyzeDataset(
        absolutePath,
        options,
      );

      // Step 4b: Collect co-author ORCIDs (skip if metadata already exists from prior run)
      const coAuthorEnrichment = await collectAuthorOrcids(absolutePath, options, bidsDescription);

      // Step 4c: License detection and enforcement
      const resolvedLicense = await resolveLicenseStep(absolutePath, options);

      // Step 4d: Data provenance
      await collectProvenance(absolutePath, options, resolvedLicense);

      // Step 4e: Show plan (resume banner or fresh) and honor --dry-run
      const planResult = showUploadPlan(absolutePath, datasetName, manifest, options);
      if (planResult.status === "stop") return;
      const { existingConfig } = planResult.value;

      // Step 4f: Deposit attestation (contributor terms, #1077). After the
      // --dry-run exit so previews never prompt; before the final confirm so
      // declining costs nothing. --yes does not satisfy it (see attestation.ts).
      let attestation: DepositAttestation;
      try {
        attestation = await resolveAttestation(options);
      } catch (attestErr) {
        console.log(chalk.red(attestErr instanceof Error ? attestErr.message : String(attestErr)));
        process.exit(1);
      }

      // Step 5: Confirm with user
      const confirmResult = await confirm(
        "Proceed with upload?",
        { yes: options.yes, no: options.no },
        true,
      );
      if (confirmResult !== "confirmed") {
        console.log(confirmResult === "declined" ? "Upload skipped." : "Upload cancelled.");
        return;
      }

      console.log();

      // Identifier preflight, again, right before the first byte goes: the steps since the first
      // screen take as long as a person likes and some write into the tree, so what is recorded
      // and sent is the tree as it is now. Only a dry run gets no record, and it returned at the
      // plan; a null here is a bug, and it stops the upload rather than sending unscreened files.
      if (identifierPreflight === null) {
        console.log(chalk.red("Identifier preflight: no record to send. Nothing was sent."));
        process.exit(1);
      }
      // The planned dates are set now, after the confirmation and before the second screen, which
      // reads the files as they are: a file left as it was keeps its date, and that screen warns.
      const dates = applyUploadDates(absolutePath, datePlan);
      for (const file of manifest.files) {
        const mtimeMs = dates.mtimes.get(file.path);
        if (mtimeMs !== undefined) file.mtimeMs = mtimeMs;
      }
      const rechecked = await recheckIdentifierPreflight(absolutePath, identifierPreflight);
      if (rechecked.status === "fail") process.exit(1);

      const { dataFiles, uploadProgress: loadedProgress } = prepareUploadProgress(
        absolutePath,
        manifest,
        options,
      );

      // Step 6: Create new dataset or resume the existing one
      const created = await createOrResumeDataset(
        absolutePath,
        options,
        datasetName,
        dataFiles,
        existingConfig,
        attestation,
        rechecked.value,
      );
      if (created.status === "fail") process.exit(1);
      const datasetInfo = created.value;

      let uploadProgress = reconcileProgressWithDataset(
        absolutePath,
        loadedProgress,
        datasetInfo.dataset_id,
      );

      // Compute the upload list AFTER reconcile: stale progress discarded above
      // must not keep filtering the list (#884).
      const filesToUpload = computeFilesToUpload(uploadProgress, dataFiles);

      // Step 6b: Accept GitHub invitation
      if ((await acceptRepoInvitation(datasetInfo)).status === "fail") process.exit(1);

      // Step 7: Initialize git-annex dataset
      // Use NEMAR user identity for all commits (including initial dataset creation)
      const author =
        config.username && config.email
          ? { name: config.username, email: config.email }
          : undefined;
      if ((await initializeAnnexDataset(absolutePath, author)).status === "fail") process.exit(1);

      // Step 8: Configure GitHub remote + ensure local branch is "main"
      if ((await configureRemotes(absolutePath, datasetInfo, options)).status === "fail") {
        process.exit(1);
      }

      // Steps 9 to 11: copy the data to S3, write the NEMAR metadata, save
      // A local S3 stand-in, only when a test names one on this machine; unset in every real run.
      const testEndpoint = loopbackTestEndpoint();
      const dataSteps = await runDataSteps(
        {
          absolutePath,
          options,
          dataFiles,
          filesToUpload,
          uploadProgress,
          datasetInfo,
          coAuthorEnrichment,
          author,
        },
        testEndpoint ? { testEndpoint } : {},
      );
      if (dataSteps.status === "fail") process.exit(1);
      uploadProgress = dataSteps.value.progress;

      // Step 12: Push metadata to GitHub, vouching only for what step 9 configured here
      const pushed = await pushMetadata(
        absolutePath,
        uploadProgress,
        dataSteps.value.expectedRemotes,
      );
      if (pushed.status === "fail") process.exit(1);

      // Step 12b: Deploy BIDS validation CI
      const ciOutcome = await deployCiStep(absolutePath, datasetInfo.dataset_id, uploadProgress);

      // Step 13: Success!
      printUploadSuccess(absolutePath, datasetInfo, ciOutcome);
    });
}

datasetCommand.addCommand(createUploadCommand());

// Screen: the publication screen's report for this copy of a dataset. It reads files on this machine
// and sends nothing: no login, no request, no write (card A9).
markLocalOnly(
  datasetCommand
    .command("screen")
    .summary("Screen a dataset for identifying information on this machine (changes nothing)")
    .description(
      [
        "Screen a dataset for identifying information with the same scan NEMAR runs when publication is requested, and print the same report. Sends nothing and changes nothing.",
        "Read: the files in the directory (--committed: the tree of HEAD), plus the git history when this is a repository.",
        "Not read: the server's own copy, the contents of sidecars and tables in earlier commits, and annexed content that is not on this machine, in the tree or in earlier commits (reported as 'content-absent': the screen is then incomplete, never clean).",
      ].join("\n\n"),
    )
    .argument("[path]", "Path to the dataset directory", ".")
    .option(
      "--committed",
      "Read the committed tree (HEAD), which is what the server screens, instead of the files as they are now",
    )
    .option("--json", "Print the report (version 2) as JSON, for scripting")
    .addHelpText(
      "after",
      `
Description:
  Runs the identifier screen that NEMAR runs when publication is requested,
  on your own copy of the dataset, and prints the same report: the status,
  the recordings read per format, each finding kind with what to do about it
  and a link to the docs, and the scanner and reader versions. Nothing is
  sent, no login is needed, and no file or git state is changed.

What is read:
  The files in the directory as they are now (--committed: the tree of HEAD,
  which is what the server screens). In a git repository the history is
  walked too: every path that ever existed goes through the path rules, and a
  recording an earlier commit held is read when its content is on this
  machine. An annexed file whose content is not here is reported as not read
  ('content-absent'); fetch it with 'nemar dataset get' and run again.

What is not read:
  The server's own copy (its storage and version manifest) and the contents of
  sidecars and tables in earlier commits. A recording whose content is not on
  this machine, in the tree or in an earlier commit, is not read either: the
  screen is then incomplete ('content-absent'), never clean. The report says so
  under the verdict.

Exit status:
  0  clean, dates-only or no-recordings
  3  direct identifiers were found
  2  anything else (a finding to review, or something was not read), or the
     screen could not be made

Examples:
  $ nemar dataset screen                          # Screen the current directory
  $ nemar dataset screen ./my-dataset --committed # What the server would screen
  $ nemar dataset screen ./my-dataset --json      # The report as JSON`,
    )
    .action(async (path: string, options: { committed?: boolean; json?: boolean }) => {
      await runDatasetScreen(path, options);
    }),
);

function formatProgressBar(
  filesDown: number,
  filesTotal: number,
  bytesDown: number,
  bytesTotal: number,
): string {
  const percent = Math.round((filesDown / filesTotal) * 100);
  const width = 20;
  const filled = Math.round((percent / 100) * width);
  const bar = `[${"=".repeat(filled)}${" ".repeat(width - filled)}]`;
  return `${bar} ${percent}% | ${filesDown}/${filesTotal} files | ${formatBytesCli(bytesDown)} / ${formatBytesCli(bytesTotal)}`;
}

/**
 * Fetch read-only S3 download credentials for a private dataset, or undefined
 * for a public one (which needs none), with the place the backend says its
 * objects are. Shared by the download and clone commands (#190). On failure it
 * prints what to do and exits, since neither command can proceed without
 * credentials. Spinner text/messages match the
 * prior inline blocks exactly. (The `get` command keeps its own flow: it does
 * an auth check before fetching.)
 */
async function fetchPrivateDatasetCreds(
  datasetId: string,
  visibility: string,
): Promise<{ credentials: S3Credentials; place: ObjectsPlace["place"] } | undefined> {
  if (visibility === "public") return undefined;
  const spinner = ora("Requesting download credentials...").start();
  try {
    const creds = await requestDownloadCredentials(datasetId);
    spinner.succeed(credentialsReceivedLine("Download", creds.credentials.expiration));
    return { credentials: toS3Credentials(creds.credentials), place: creds.s3 };
  } catch (error) {
    spinner.fail("Failed to get download credentials");
    console.error(chalk.red(`  ${(error as Error).message}`));
    if (!(error instanceof StorageLocationError)) {
      console.error(
        chalk.dim("Private datasets require authentication. Run 'nemar auth login' first."),
      );
    }
    process.exit(1);
  }
}

/**
 * Handle download of an OpenNeuro dataset (ds######).
 * Downloads directly from OpenNeuro's public S3 bucket.
 * Primary: AWS CLI (fast). Fallback: direct HTTPS (slower, no extra deps).
 */
async function handleOpenNeuroDownload(
  datasetId: string,
  // `verify?: boolean` mirrors runHttpDownload's option: `--no-verify` is a
  // documented no-op here too, since this path already checks size only
  // (AWS CLI sync, or the shared size-verified pool in lib/file-download.ts)
  // and never computes a checksum for OpenNeuro's files.
  options: { output?: string; jobs?: string; data?: boolean; verify?: boolean },
): Promise<void> {
  // Warning: no version control
  console.log();
  console.log(chalk.yellow("OpenNeuro Dataset"));
  console.log(
    chalk.yellow(
      "This dataset will be downloaded as plain files from OpenNeuro's public S3 bucket.",
    ),
  );
  console.log(
    chalk.yellow(
      "Unlike NEMAR datasets, there is no git-annex version tracking or selective file download.",
    ),
  );
  console.log(chalk.dim("For full version control, use DataLad directly:"));
  console.log(chalk.dim(`  datalad install https://github.com/OpenNeuroDatasets/${datasetId}`));
  console.log();

  if (options.data === false) {
    console.log(
      chalk.yellow(
        "Note: --no-data is not supported for OpenNeuro downloads. Downloading all files.",
      ),
    );
    console.log();
  }

  if (options.verify === false) {
    console.error(
      chalk.dim(
        "Note: --no-verify has no effect here; OpenNeuro downloads already check size only " +
          "and have no checksum step to skip.",
      ),
    );
  }

  const outputPath = options.output || datasetId;
  const absoluteOutput = resolve(outputPath);

  if (existsSync(absoluteOutput)) {
    console.log(chalk.red(`Error: Output path already exists: ${absoluteOutput}`));
    console.log("Remove or rename the existing directory and try again.");
    process.exit(1);
  }

  // Check AWS CLI once and pass the result through to avoid spawning twice
  const hasAwsCli = await isAwsCliAvailable();

  const checkSpinner = ora(`Checking OpenNeuro for ${datasetId}...`).start();
  let exists: boolean;
  try {
    exists = await openNeuroDatasetExists(datasetId, hasAwsCli);
  } catch (err) {
    checkSpinner.fail(`Could not reach OpenNeuro: ${(err as Error).message}`);
    process.exit(1);
  }
  if (!exists) {
    checkSpinner.fail(`Dataset ${datasetId} not found on OpenNeuro`);
    process.exit(1);
  }
  checkSpinner.succeed(`Found ${datasetId} on OpenNeuro`);

  if (hasAwsCli) {
    // Primary path: AWS CLI
    console.log();
    console.log(chalk.bold("Download Plan:"));
    console.log(`  Dataset: ${datasetId} (OpenNeuro)`);
    console.log(`  Output:  ${absoluteOutput}`);
    console.log("  Method:  AWS CLI (aws s3 sync)");
    console.log();

    console.log(chalk.bold("Downloading data files..."));

    const result = await downloadWithAwsCli(datasetId, absoluteOutput, (count) => {
      process.stderr.write(`\r${chalk.cyan(`  ${count} files downloaded`)}`);
    });

    process.stderr.write(`\r${" ".repeat(40)}\r`);

    if (!result.success) {
      console.log(chalk.red(`Download failed: ${result.error}`));
      process.exit(1);
    }

    console.log(chalk.green(`Downloaded ${result.filesDownloaded} files`));
  } else {
    // Fallback path: direct HTTPS
    console.log();
    console.log(chalk.yellow("AWS CLI not found. Using direct HTTPS download."));
    console.log(chalk.yellow("This will be slower than AWS CLI. To install it:"));
    console.log(
      chalk.dim("  https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html"),
    );
    console.log();

    const listSpinner = ora("Listing dataset files...").start();
    let objects: Awaited<ReturnType<typeof listOpenNeuroObjects>>;
    try {
      objects = await listOpenNeuroObjects(datasetId);
    } catch (err) {
      listSpinner.fail(`Failed to list files: ${(err as Error).message}`);
      process.exit(1);
    }

    if (objects.length === 0) {
      listSpinner.fail("No files found in dataset");
      process.exit(1);
    }

    const totalBytes = objects.reduce((sum, o) => sum + o.size, 0);
    listSpinner.succeed(`${objects.length} files (${formatBytesCli(totalBytes)})`);

    console.log(chalk.bold("Download Plan:"));
    console.log(`  Dataset: ${datasetId} (OpenNeuro)`);
    console.log(`  Output:  ${absoluteOutput}`);
    console.log("  Method:  HTTPS (direct download)");
    console.log(`  Files:   ${objects.length} (${formatBytesCli(totalBytes)})`);
    console.log();

    console.log(chalk.bold("Downloading data files..."));

    // Same ceiling as the NEMAR HTTP path, and said out loud for the same
    // reason: the pool clamps silently, so a -j the transfer will not honour
    // has to be reported rather than discovered from the progress bar.
    const requestedJobs = Number.parseInt(options.jobs || "8", 10);
    const concurrency = Math.min(requestedJobs, MAX_CONCURRENCY);
    if (requestedJobs > MAX_CONCURRENCY) {
      console.log(
        chalk.yellow(
          `Note: --jobs ${requestedJobs} capped at ${MAX_CONCURRENCY} parallel HTTP requests.`,
        ),
      );
    }
    const result = await downloadWithHttps(datasetId, absoluteOutput, objects, {
      concurrency,
      onProgress: (filesDown, filesTotal, bytesDown, bytesTotal) => {
        process.stderr.write(
          `\r${chalk.cyan(formatProgressBar(filesDown, filesTotal, bytesDown, bytesTotal))}`,
        );
      },
    });

    process.stderr.write(`\r${" ".repeat(80)}\r`);

    if (!result.success) {
      console.log(chalk.red(`\nDownload incomplete: ${result.error}`));
      if (result.filesDownloaded > 0) {
        console.log(
          chalk.yellow(
            `${result.filesDownloaded} files succeeded. Re-run to retry failed files (resume support).`,
          ),
        );
      }
      console.log(`\n  Location: ${chalk.cyan(absoluteOutput)}`);
      process.exit(1);
    }

    console.log(
      chalk.green(
        `Downloaded ${result.filesDownloaded} files (${formatBytesCli(result.totalBytes)})`,
      ),
    );
  }

  console.log();
  console.log(chalk.green.bold("Download complete!"));
  console.log();
  console.log(`  Location: ${chalk.cyan(absoluteOutput)}`);
  console.log();
}

/**
 * `nemar dataset download` over plain HTTP: no git, no git-annex, no GitHub.
 *
 * Reached by `--http`, and automatically when git-annex is missing or too old.
 * Everything it needs comes from the data plane's version listing plus one
 * manifest request; see lib/http-download.ts for why that is addressed through
 * the configured API origin rather than data.nemar.org.
 *
 * The git-annex-only flags are refused rather than ignored. `--update` and
 * `--prune` reconcile a clone against its remote, and there is no clone here;
 * silently doing nothing would look like success and leave stale files in
 * place. `--resume` is refused for a sharper reason: on the annex path it runs
 * a set of checks this path cannot make (the target is a clone of THIS dataset,
 * the tree is clean, it is not behind upstream), so accepting the flag would
 * imply guarantees that do not hold. Resuming needs no flag here anyway.
 */
async function runHttpDownload(
  datasetId: string,
  options: {
    output?: string;
    jobs?: string;
    data?: boolean;
    update?: boolean;
    prune?: boolean;
    resume?: boolean;
    requireComplete?: boolean;
    /**
     * `--no-verify` negated to `options.verify === false` (Commander's
     * `--no-` convention). Unlike the git-annex path, this is a documented
     * no-op here: `downloadEntries`/`downloadFiles` already check size only
     * and never compute a checksum (ADR 0062), so there is no verification
     * step to skip. Accepted rather than refused so the flag works "regardless
     * of transport" (#1523) -- a script that always passes --no-verify must
     * not break on the run where git-annex happens to be missing.
     */
    verify?: boolean;
  },
  filter: BidsFilterResult,
): Promise<void> {
  for (const [flag, set, why] of [
    ["--update", options.update, "reconciles a clone against its remote"],
    ["--prune", options.prune, "reconciles a clone against its remote"],
    ["--resume", options.resume, "runs clone checks this path cannot make"],
  ] as const) {
    if (set) {
      console.log(chalk.red(`Error: ${flag} needs a git-annex clone (it ${why}).`));
      if (flag === "--resume") {
        console.log(
          chalk.dim("  An HTTP download always resumes: re-run the same command and any file"),
        );
        console.log(chalk.dim("  already present at its declared size is skipped."));
      } else {
        console.log(chalk.dim("  Install git-annex, or re-download into a fresh directory."));
      }
      process.exit(1);
    }
  }

  if (options.verify === false) {
    console.error(
      chalk.dim(
        "Note: --no-verify has no effect here; an HTTP download already checks size only " +
          "and has no checksum step to skip.",
      ),
    );
  }

  const jobs = Number.parseInt(options.jobs || "4", 10);
  if (Number.isNaN(jobs) || jobs < 1) {
    console.log(chalk.red(`Error: --jobs must be a positive integer (got "${options.jobs}").`));
    process.exit(1);
  }
  const concurrency = Math.min(jobs, MAX_CONCURRENCY);
  if (jobs > MAX_CONCURRENCY) {
    console.log(
      chalk.yellow(`Note: --jobs ${jobs} capped at ${MAX_CONCURRENCY} parallel HTTP requests.`),
    );
  }

  const outputPath = options.output || datasetId;
  const absoluteOutput = resolve(outputPath);

  const spinner = ora("Reading the published file list...").start();
  let entries: DataPlaneManifestEntry[];
  let version: string;
  try {
    version = (await fetchVersions(datasetId)).latest;
    entries = await fetchManifest(datasetId, version);
  } catch (error) {
    spinner.fail("Could not read the file list");
    if (error instanceof DataPlaneUnavailableError) {
      console.log(chalk.red(`  ${error.message}`));
      process.exit(1);
    }
    throw error;
  }
  spinner.succeed(`${version}: ${entries.length} files published`);

  // What is already in the target directory decides whether writing into it is
  // safe at all. See inspectOutputDir for why each of these corrupts silently.
  const conflict = inspectOutputDir(absoluteOutput, datasetId, version);
  if (conflict) {
    console.log();
    if (conflict.kind === "git-repo") {
      console.log(chalk.red(`Error: ${absoluteOutput} is a git repository.`));
      console.log(
        chalk.dim("  Writing plain files into a git-annex clone corrupts its object store."),
      );
      console.log(chalk.dim("  Use a different -o directory, or 'nemar dataset get' in place."));
    } else if (conflict.kind === "other-dataset") {
      console.log(
        chalk.red(`Error: ${absoluteOutput} already holds dataset ${conflict.datasetId}.`),
      );
      console.log(chalk.dim("  Downloading a second dataset on top of it would merge the two."));
    } else {
      console.log(chalk.red(`Error: ${absoluteOutput} holds ${datasetId} ${conflict.version}.`));
      console.log(
        chalk.dim(
          `  Resuming into it would mix ${conflict.version} and ${version}: files whose size is`,
        ),
      );
      console.log(
        chalk.dim(
          "  unchanged between versions are skipped, including dataset_description.json, so",
        ),
      );
      console.log(chalk.dim("  the tree would misreport its own version. Use a fresh directory."));
    }
    process.exit(1);
  }

  const selected = selectEntries(entries, filter, { metadataOnly: options.data === false });
  const totalBytes = selected.reduce((sum, entry) => sum + entry.size, 0);

  if (selected.length === 0) {
    // Separate "your filters matched nothing" from "the manifest listed
    // nothing": blaming filters the user did not pass sends them to debug the
    // wrong thing.
    console.log(
      chalk.yellow(
        filter.active || options.data === false
          ? "Nothing matched the requested filters; nothing to download."
          : `${datasetId} ${version} lists no files; nothing to download.`,
      ),
    );
    if (options.requireComplete) process.exit(1);
    return;
  }

  console.log();
  console.log(chalk.bold("Download plan:"));
  console.log(`  Dataset: ${chalk.cyan(datasetId)} ${chalk.dim(version)}`);
  console.log(`  Output:  ${absoluteOutput}`);
  console.log(`  Method:  HTTP (no git-annex), ${concurrency} parallel`);
  console.log(`  Files:   ${selected.length} (${formatBytesCli(totalBytes)})`);
  for (const line of filter.summary) {
    console.log(chalk.dim(`  ${line}`));
  }
  if (options.data === false) {
    console.log(chalk.dim("  metadata only (--no-data)"));
  }
  console.log();

  const result = await downloadEntries(selected, absoluteOutput, {
    concurrency,
    onProgress: (filesDone, filesTotal, bytesDone) => {
      process.stderr.write(
        `\r${chalk.cyan(formatProgressBar(filesDone, filesTotal, bytesDone, totalBytes))}`,
      );
    },
  });
  process.stderr.write(`\r${" ".repeat(80)}\r`);

  // Stamp before reporting: a partial tree still has an identity, and the next
  // run has to be able to tell which version it holds.
  writeSnapshotStamp(absoluteOutput, datasetId, version);

  if (result.errors.length > 0) {
    const fetched = result.filesDownloaded + result.filesSkipped;
    console.log(
      chalk.yellow(
        `Downloaded ${fetched} of ${selected.length} files; ${result.errors.length} failed:`,
      ),
    );
    for (const message of result.errors.slice(0, 10)) {
      console.log(chalk.red(`  ${message}`));
    }
    const listPath = writeFailureList(absoluteOutput, result.errors);
    if (result.errors.length > 10) {
      console.log(
        chalk.dim(
          listPath
            ? `  ... and ${result.errors.length - 10} more; the full list is at ${listPath}`
            : `  ... and ${result.errors.length - 10} more`,
        ),
      );
    }
    console.log(chalk.dim("  Re-run the same command to retry only the missing files."));
  } else {
    console.log(
      chalk.green(
        `Downloaded ${result.filesDownloaded} files (${formatBytesCli(result.bytesDownloaded)})${result.filesSkipped > 0 ? `, ${result.filesSkipped} already present` : ""}`,
      ),
    );
  }

  console.log();
  console.log(`  Location: ${chalk.cyan(absoluteOutput)}`);
  printSnapshotCaveat(absoluteOutput);
  console.log();

  // ADR 0005 separates "the archive does not have it" -- reportable, still a
  // successful run -- from a transport, auth or disk fault, which is a failed
  // run whatever the tallies say. The git-annex path draws the same line in
  // classifyGetOutcome. Exiting 0 after a dropped connection is what turns
  // `download && analyze` into an analysis of half a dataset.
  if (result.hadInfrastructureFailure || (result.errors.length > 0 && options.requireComplete)) {
    process.exit(1);
  }
}

// Download command. Built by a factory rather than attached inline because
// `nemar download` registers a SECOND instance of it at the root (a Command
// belongs to exactly one parent), and the two must not drift.
export function createDownloadCommand(): Command {
  return new Command("download")
    .description("Download a dataset from NEMAR or OpenNeuro")
    .argument("<dataset-id>", "Dataset ID (e.g., nm000104 or OpenNeuro ds000248)")
    .argument("[paths...]", "With --zarr: BIDS paths of the recordings to download")
    .option(
      "-o, --output <path>",
      "Output directory (default: ./<dataset-id>; --zarr: <data root>/<dataset-id>, and -o is that folder)",
    )
    .option("-j, --jobs <number>", "Parallel download streams (default: 4)", "4")
    .option("--no-data", "Download metadata only (skip large data files)")
    .option("--resume", "Resume a partial download into an existing clone")
    .option("--update", "Pull only the version diff into an existing clone")
    .option(
      "--prune",
      "With --update, drop annex objects that no longer exist upstream; with --zarr, delete older downloaded versions the new one covers (after asking)",
    )
    .option("--subjects <list>", "Comma-separated subjects (e.g. sub-01,02)")
    .option("--sessions <list>", "Comma-separated sessions (e.g. ses-pre,post)")
    .option("--tasks <list>", "Comma-separated tasks (e.g. rest,nback)")
    .option("--runs <list>", "Comma-separated runs (e.g. 1,2 — matches run-1 and run-01)")
    .option("--datatypes <list>", "Comma-separated BIDS datatypes (e.g. eeg,emg)")
    .option("--include <globs>", "Comma-separated extra include globs")
    .option("--exclude <globs>", "Comma-separated exclude globs (e.g. sourcedata/**)")
    .option("--stimuli", "Include stimuli/ content (skipped by default; can be large)")
    .option("--derivatives", "Include derivatives/ content (skipped by default; can be large)")
    .option(
      "--http",
      "Download over plain HTTP without git or git-annex (a file snapshot, not a repository)",
    )
    .option(
      "--skip-port-check",
      "Skip the porting-in-progress check (use if falsely blocked on an OpenNeuro-sourced dataset)",
    )
    .option(
      "--require-complete",
      "Exit non-zero if any file is unavailable from the archive (for strict pipelines)",
    )
    .option(
      "--no-verify",
      "Skip git-annex checksum verification for this run only (size is still checked); " +
        "a documented no-op on --http or OpenNeuro downloads, which already check size only",
    )
    .option(
      "--zarr",
      "Download the dataset's Zarr serving copy into the data root (see 'nemar zarr download --help')",
    )
    .option("--data-root <dir>", "With --zarr: data root for this run")
    .option("--level0-only", "With --zarr: leave out the downsampled views")
    .option("--verify-local", "With --zarr: re-hash every file on disk against its record")
    .option("--verify-remote", "With --zarr: compare every file's ETag with the server's")
    .option("-y, --yes", "With --zarr: confirm prompts (large downloads, -o, --prune)")
    .option("--json", "With --zarr: print the report as JSON")
    .addHelpText(
      "after",
      ({ command }) => `
Description:
  Download a BIDS dataset from NEMAR or OpenNeuro.

  NEMAR datasets (nm/on prefix) use git-annex for efficient data transfer
  with parallel streams and version tracking.

  OpenNeuro datasets (ds prefix) are downloaded as plain files from
  OpenNeuro's public S3 bucket. No account or git-annex required.

  For NEMAR datasets, content under stimuli/ and derivatives/ is skipped by
  default because these folders can be very large. The git-annex pointers
  are still cloned, so you can fetch them later with 'nemar dataset get
  --stimuli' or 'nemar dataset get --derivatives' from inside the dataset
  directory. (OpenNeuro datasets ignore these flags; the full tree is
  always downloaded.)

Requirements:
  - git-annex installed (NEMAR datasets only), or --http for a file snapshot
  - NEMAR account (for private datasets)
  - AWS CLI recommended for OpenNeuro downloads (falls back to HTTPS)

Without git-annex:
  --http downloads over plain HTTP with no git, git-annex or GitHub account,
  and is used automatically when git-annex is missing. It honors the same
  filters and writes the same BIDS tree, but the result is a file snapshot,
  not a repository: 'commit', 'push' and 'update' need a git-annex clone.
  Re-running resumes, since a file already present at its declared size is
  skipped.

Verification:
  By default every file is checksum-verified against its git-annex key as it
  arrives. --no-verify skips that hash for this run only (never written to
  git config); size is still checked, so a truncated or wrong-size file is
  still rejected, but wrong content at the right size is not caught. Use it
  only over a trusted link, to save the CPU time hashing costs on a large
  dataset. It is a documented no-op on --http and OpenNeuro downloads, which
  already verify by size alone and have no checksum step to skip.

Zarr copy (--zarr):
  Downloads the Zarr serving copy instead of the BIDS files, into
  <data root>/<id>/zarr/<version>/ (NEMAR datasets only). It is the same as
  'nemar zarr download', whose --help has the rules. -o X is the dataset folder
  itself (X/zarr/<version>/). A download never narrows the kept selection.

Examples:
  $ ${invokedAs(command)} nm000104              # Download NEMAR dataset (skips stimuli/derivatives)
  $ ${invokedAs(command)} nm000104 -o ./data    # Custom output directory
  $ ${invokedAs(command)} nm000104 --no-data    # Metadata only (fast)
  $ ${invokedAs(command)} nm000104 -j 8         # More parallel streams
  $ ${invokedAs(command)} nm000104 --resume     # Resume partial download
  $ ${invokedAs(command)} nm000104 --update     # Pull only the version diff
  $ ${invokedAs(command)} nm000104 --update --prune  # Plus drop orphan objects
  $ ${invokedAs(command)} nm000104 --http       # No git-annex needed (snapshot)
  $ ${invokedAs(command)} nm000104 --no-verify  # Skip checksum verification (size still checked)
  $ ${invokedAs(command)} nm000104 --subjects sub-01,02      # Only these subjects
  $ ${invokedAs(command)} nm000104 --tasks rest --datatypes eeg  # Subset
  $ ${invokedAs(command)} nm000104 --stimuli                 # Also download stimuli/
  $ ${invokedAs(command)} nm000104 --stimuli --derivatives   # Download everything
  $ ${invokedAs(command)} ds000248              # Download from OpenNeuro
  $ ${invokedAs(command)} nm000104 --zarr              # The Zarr copy, into the data root
  $ ${invokedAs(command)} nm000104 --zarr sub-01/eeg   # Only these recordings of it`,
    )
    .action(async (datasetId, paths: string[], options) => {
      // `--zarr` is the same backend as `nemar zarr download` (ADR 0196 decision 4); options of
      // the BIDS download that it does not support are refused there, by name.
      if (options.zarr) {
        const result = await runZarrDownloadCommand([datasetId, ...paths], options);
        if (result.code !== 0) {
          process.exitCode = 1;
          if (result.answered) markReportedExit();
          else unmarkReportedExit();
        }
        return;
      }
      const zarrOnly = [
        ["paths", paths.length > 0],
        ["--data-root", options.dataRoot !== undefined],
        ["--level0-only", options.level0Only === true],
        ["--verify-local", options.verifyLocal === true],
        ["--verify-remote", options.verifyRemote === true],
        ["--yes", options.yes === true],
        ["--json", options.json === true],
      ].filter(([, used]) => used);
      if (zarrOnly.length > 0) {
        console.log(
          chalk.red(`Error: ${zarrOnly.map(([n]) => n).join(", ")} can only be used with --zarr.`),
        );
        process.exit(1);
      }
      // OpenNeuro datasets (ds######) - check for NEMAR counterpart first
      const effectiveId = await resolveOpenNeuroId(datasetId);
      if (!effectiveId) {
        await handleOpenNeuroDownload(datasetId, options);
        return;
      }

      if (options.resume && options.update) {
        console.log(chalk.red("Error: --resume and --update are mutually exclusive."));
        process.exit(1);
      }
      if (options.prune && !options.update) {
        console.log(chalk.red("Error: --prune requires --update."));
        process.exit(1);
      }

      // Commander's `--no-verify` negates an implicit `verify` default of
      // true, the same pattern `--no-data` uses above: `options.verify` is
      // `undefined` unless the flag was passed, in which case it is `false`.
      const noVerify = options.verify === false;

      const filter = buildBidsFilterArgs({
        subjects: options.subjects,
        sessions: options.sessions,
        tasks: options.tasks,
        runs: options.runs,
        datatypes: options.datatypes,
        include: options.include,
        exclude: options.exclude,
        excludeStimuli: options.stimuli !== true,
        excludeDerivatives: options.derivatives !== true,
      });

      if (filter.active && options.data === false) {
        console.log(
          chalk.red(
            "Error: --no-data cannot be combined with BIDS filters (--subjects, --tasks, etc.). Filters imply data download.",
          ),
        );
        process.exit(1);
      }

      // --http is decided BEFORE any prerequisite check, because the checks are
      // the thing it exists to skip. `COMMAND_TOOLS.download` requires the GitHub
      // CLI, and this path needs no git, no git-annex and no GitHub account --
      // demanding `gh` on a container or a login node would deny the flag on
      // exactly the machines it was built for.
      if (options.http) {
        await runHttpDownload(effectiveId, options, filter);
        return;
      }

      // Step 1: Check prerequisites (fast, parallel checks)
      await checkPrerequisitesForCommand("download");

      let spinner = ora("Checking git-annex...").start();
      const prereqs = await checkDownloadPrerequisites();

      // Fall back rather than exit. A missing git-annex used to be a hard stop,
      // which is a poor answer to "I just want the files" when the data plane
      // already serves every byte over plain HTTPS. The fallback is announced
      // rather than silent: it produces a snapshot, not a repository, and someone
      // who wanted a repository has to learn that they did not get one.
      if (!prereqs.allPassed) {
        // The headline reports what actually failed. `checkDownloadPrerequisites`
        // also fails a git-annex that is installed but too old, and telling that
        // user it is "not available" sends them to install what they already have.
        spinner.warn(
          prereqs.gitAnnex.installed
            ? `git-annex ${prereqs.gitAnnex.version} is not usable here`
            : "git-annex is not installed",
        );
        for (const error of prereqs.errors) {
          console.log(chalk.dim(`  ${error}`));
        }
        console.log(chalk.yellow("  Falling back to a plain HTTP download (a file snapshot)."));
        console.log(
          chalk.dim("  Pass --http to choose this path deliberately and skip this notice."),
        );
        console.log();
        await runHttpDownload(effectiveId, options, filter);
        return;
      }

      spinner.succeed(`git-annex ${prereqs.gitAnnex.version}`);

      // Step 2: Get dataset info from backend
      spinner = ora(`Fetching dataset info for ${effectiveId}...`).start();

      let datasetInfo: Dataset;
      try {
        datasetInfo = await getDataset(effectiveId);
        spinner.succeed(`Found dataset: ${datasetInfo.name}`);
      } catch (error) {
        // Branch on the error KIND. This used to say "Dataset not found" for anything
        // that threw, so an unreachable backend was reported as a 404: the CLI
        // asserting a fact about the dataset from a request that never got an answer.
        // Surfaced while fencing the test suite off from production -- the surviving
        // output under a connection failure was "Dataset not found" immediately
        // followed by "Network error: Could not connect".
        spinner.fail(datasetLookupFailure(error));
        if (error instanceof ApiError) {
          console.log(chalk.red(`  ${error.message}`));
        } else {
          console.log(chalk.red(`  ${(error as Error).message}`));
        }
        process.exit(1);
      }

      // Step 3: Check if dataset is accessible
      if (!datasetInfo.github_repo) {
        console.log(chalk.red("Error: Dataset repository not available"));
        process.exit(1);
      }

      // Determine output path
      const outputPath = options.output || effectiveId;
      const absoluteOutput = resolve(outputPath);

      // Paths to fetch with `git annex get`. Undefined → full retrieval. Used by
      // --update to limit the get to changed annex keys.
      let updatePaths: string[] | undefined;

      // Resume / update modes share validation: target must exist, be a git-annex
      // clone of the requested dataset, with a clean working tree.
      const reuseMode = options.resume ? "resume" : options.update ? "update" : null;

      if (reuseMode) {
        if (!existsSync(absoluteOutput)) {
          console.log(chalk.red(`Error: --${reuseMode} target does not exist: ${absoluteOutput}`));
          console.log(chalk.dim(`Drop --${reuseMode} to perform a fresh clone.`));
          process.exit(1);
        }

        spinner = ora(`Validating ${reuseMode} target...`).start();

        if (!(await isGitAnnexDataset(absoluteOutput))) {
          spinner.fail("Not a git-annex dataset");
          console.log(chalk.red(`  ${absoluteOutput} is not a git-annex repository.`));
          console.log(chalk.dim(`--${reuseMode} requires a previous clone of the same dataset.`));
          process.exit(1);
        }

        const existingId = await getDatasetIdFromRemote(absoluteOutput);
        if (existingId !== effectiveId) {
          spinner.fail("Dataset ID mismatch");
          console.log(
            chalk.red(
              `  Expected ${effectiveId}, but ${absoluteOutput} is a clone of ${existingId ?? "an unknown repo"}.`,
            ),
          );
          process.exit(1);
        }

        const dirtyCheck = await isWorkingTreeDirty(absoluteOutput);
        if (dirtyCheck.error) {
          spinner.fail("Could not check working tree status");
          console.log(chalk.red(`  ${dirtyCheck.error}`));
          process.exit(1);
        }
        if (dirtyCheck.dirty) {
          spinner.fail("Working tree is dirty");
          console.log(chalk.red(`  Refusing to ${reuseMode} with uncommitted local changes.`));
          console.log(chalk.dim("  Commit, stash, or discard them first."));
          process.exit(1);
        }

        // Refresh remote refs so we can compare versions and (for update) merge.
        const fetchResult = await gitFetchOrigin(absoluteOutput);
        if (!fetchResult.success) {
          spinner.fail("Failed to fetch remote refs");
          console.log(chalk.red(`  ${fetchResult.error}`));
          process.exit(1);
        }

        const localRead = readLocalDatasetVersion(absoluteOutput);
        if (localRead.error) {
          console.log(chalk.yellow(`  Warning: ${localRead.error}`));
        }
        const remoteRead = await readRemoteHeadDatasetVersion(absoluteOutput);
        for (const w of remoteRead.warnings) {
          console.log(chalk.yellow(`  Warning: ${w}`));
        }
        const localVersion = localRead.version;
        const remoteVersion = remoteRead.version;

        if (options.resume) {
          if (localVersion && remoteVersion && localVersion !== remoteVersion) {
            spinner.fail("Local clone is behind upstream");
            console.log(
              chalk.red(`  Local version: ${localVersion} | Remote HEAD: ${remoteVersion}`),
            );
            console.log(
              chalk.dim("  Run `nemar dataset download <id> --update` to pull the version diff."),
            );
            process.exit(1);
          }
          spinner.succeed(`Resume target verified: ${effectiveId}`);
        } else {
          // --update path
          if (localVersion && remoteVersion && localVersion === remoteVersion) {
            spinner.succeed(`Already up to date (${localVersion})`);
            process.exit(0);
          }
          spinner.succeed(`Update plan: ${localVersion ?? "unknown"} → ${remoteVersion ?? "HEAD"}`);

          if (localVersion && remoteVersion) {
            spinner = ora("Computing version diff from manifests...").start();
            try {
              const [fromManifest, toManifest] = await Promise.all([
                getManifest(effectiveId, localVersion),
                getManifest(effectiveId, remoteVersion),
              ]);
              const diff = diffManifests(fromManifest, toManifest);
              spinner.succeed(
                `Diff: +${diff.added.length} added, ~${diff.changed.length} changed, -${diff.removed.length} removed`,
              );
              updatePaths = [...diff.added, ...diff.changed];
              if (updatePaths.length === 0) {
                console.log(
                  chalk.dim("  No annex content changes between versions; metadata-only update."),
                );
              }
            } catch (err) {
              const message = (err as Error).message;
              spinner.warn(`Manifest diff unavailable: ${message}`);
              if (/401|403|unauthor/i.test(message)) {
                console.log(
                  chalk.yellow("  Looks like an auth issue. Run `nemar auth status` to verify."),
                );
              } else if (!/404|not found/i.test(message)) {
                console.log(
                  chalk.yellow("  Unexpected manifest error. Please report if this recurs."),
                );
              }
              console.log(
                chalk.dim("  Falling back to full git annex get (skips already-present files)."),
              );
              updatePaths = undefined;
            }
          }

          // Refuse on git-annex adjusted branches: a normal git merge corrupts
          // the adjusted view. Users on adjusted clones should run `git annex
          // sync` (or rename their default branch) before --update.
          const localBranch = await getCurrentBranch(absoluteOutput);
          if (localBranch?.startsWith("adjusted/")) {
            console.log(
              chalk.red(
                `  --update is not supported on git-annex adjusted branches (${localBranch}).`,
              ),
            );
            console.log(
              chalk.dim(
                "  Run `git -C <clone> annex sync` to bring the clone onto a normal branch first.",
              ),
            );
            process.exit(1);
          }

          spinner = ora("Resolving remote tracking branch...").start();
          const upstreamRef = await resolveUpstreamRef(absoluteOutput);
          if (!upstreamRef.ref) {
            spinner.fail("Cannot resolve remote tracking branch");
            console.log(chalk.red(`  ${upstreamRef.error ?? "no upstream ref found"}`));
            process.exit(1);
          }
          spinner.text = `Fast-forwarding to ${upstreamRef.ref}...`;
          const mergeResult = await gitMergeFastForward(absoluteOutput, upstreamRef.ref);
          if (!mergeResult.success) {
            spinner.fail("Cannot fast-forward (local has diverging commits)");
            console.log(chalk.red(`  ${mergeResult.error}`));
            console.log(
              chalk.dim("  Use `nemar dataset update` (PR workflow) to push local changes first."),
            );
            process.exit(1);
          }
          spinner.succeed(`Merged ${upstreamRef.ref}`);
        }
      } else if (existsSync(absoluteOutput)) {
        console.log(chalk.red(`Error: Output path already exists: ${absoluteOutput}`));
        console.log(
          "Remove or rename the existing directory, or pass --resume / --update to reuse it.",
        );
        process.exit(1);
      }

      console.log();
      const planLabel = options.update
        ? "Update Plan:"
        : options.resume
          ? "Resume Plan:"
          : "Download Plan:";
      console.log(chalk.bold(planLabel));
      console.log(`  Dataset: ${datasetInfo.name} (${effectiveId})`);
      console.log(`  Output: ${absoluteOutput}`);
      console.log(`  Data files: ${options.data === false ? "metadata only" : "included"}`);
      if (options.data !== false) {
        console.log(`  Parallel jobs: ${options.jobs}`);
      }
      if (options.update && updatePaths && updatePaths.length > 0) {
        console.log(`  Files to fetch: ${updatePaths.length}`);
      }
      if (filter.active) {
        for (const line of filter.summary) {
          console.log(`  Filter ${line}`);
        }
      }
      console.log();

      // Step 4: Clone the dataset (metadata) — skipped on resume / update.
      if (!reuseMode) {
        const repoUrl = `https://github.com/${datasetInfo.github_repo}.git`;
        spinner = ora("Cloning metadata from GitHub...").start();

        const cloneResult = await cloneDataset(repoUrl, absoluteOutput);
        if (!cloneResult.success) {
          spinner.fail("Failed to clone dataset");
          console.log(chalk.red(`  ${cloneResult.error}`));
          process.exit(1);
        }

        spinner.succeed("Metadata cloned");
      }

      // OpenNeuro-sourced datasets only get their git-annex S3 objects after
      // the import workflow's final push (which carries the .nemar/metadata.json
      // commit). If the marker commit is missing locally, the porting matrix
      // job is still mid-flight — the subsequent `git annex get` would fail
      // with a cryptic "remote unavailable" error. Bail early with a clear
      // retry hint. See nemarOrg/nemar-cli#460.
      if (!options.skipPortCheck && datasetInfo.source === "openneuro" && options.data !== false) {
        const marker = await detectImportMarker(absoluteOutput);
        // "unknown" = git unavailable or non-git dir; skip port check and let git-annex handle it
        if (marker === "absent") {
          console.log();
          console.log(chalk.yellow("Porting still in progress."));
          console.log(
            chalk.dim(
              "  This dataset is being imported from OpenNeuro. Data files are not yet available.",
            ),
          );
          console.log(chalk.dim("  The metadata-only clone is already at the path above."));
          console.log(chalk.dim("  Wait 5–30 minutes (depending on dataset size), then run:"));
          console.log(chalk.dim(`    cd ${absoluteOutput} && nemar dataset get`));
          console.log(chalk.dim("  Run 'nemar dataset status <id>' to track porting progress."));
          console.log(
            chalk.dim(
              "  Pass --skip-port-check to bypass this check if you are certain porting is complete.",
            ),
          );
          process.exit(1);
        }
      }

      // For private datasets, fetch temporary S3 download credentials.
      const privateAccess = await fetchPrivateDatasetCreds(effectiveId, datasetInfo.visibility);
      const s3Creds = privateAccess?.credentials;

      // Enable S3 remote if available (new datasets have it; old ones use web URLs)
      const s3Enable = await enableS3Remote(
        absoluteOutput,
        "nemar-s3",
        s3Creds,
        privateAccess?.place,
      );
      if (s3Enable.enabled) {
        console.log(chalk.dim("  S3 remote enabled for data downloads"));
      } else if (!s3Enable.success) {
        console.log(chalk.yellow(`  Warning: Could not enable S3 remote: ${s3Enable.error}`));
      }

      // Step 5: Get data files with progress (unless --no-data)
      const skipGet =
        options.data === false || (options.update && updatePaths && updatePaths.length === 0);
      if (skipGet) {
        if (options.data === false) {
          console.log(chalk.dim("Skipping data files (--no-data flag)"));
        }
      } else {
        for (const line of filter.summary) {
          console.log(chalk.dim(`  ${line}`));
        }
        console.log(chalk.bold(`Downloading data files (${options.jobs} parallel streams)...`));

        // Pre-count pending files+bytes so the progress bar has an authoritative
        // denominator. Falls back to non-percent display if precount fails.
        const matchArgs = filter.args.length > 0 ? filter.args : undefined;
        const pending = await countPendingDownload(absoluteOutput, undefined, matchArgs);
        const tracker = new DownloadProgressTracker(
          pending?.fileCount ?? 0,
          pending?.totalBytes ?? 0,
        );

        const getResult = await getDatasetData(absoluteOutput, {
          jobs: Number.parseInt(options.jobs, 10),
          credentials: s3Creds,
          objectsPrefix: privateAccess?.place.prefix,
          paths: updatePaths,
          extraArgs: matchArgs,
          requireComplete: Boolean(options.requireComplete),
          noVerify,
          onProgress: (line) => tracker.processLine(line),
        });

        if (!getResult.success) {
          // Counts are honest on the failure arm too: --require-complete can
          // fail a run that still landed files, and the tracker should say so.
          tracker.finish(getResult.filesDownloaded);
          console.log(chalk.red(`Failed to download data files: ${getResult.error}`));
          console.log(
            chalk.dim("The dataset was cloned but data files are not available locally."),
          );
          console.log(
            chalk.dim(`You can try again with: cd ${absoluteOutput} && nemar dataset get`),
          );
          // Print before exiting: a no-verify mismatch is carried on every
          // outcome arm (#1525 review round 3), and this is the failure arm.
          printNoVerifyMismatches(getResult.noVerifyMismatches);
          if (s3Creds) {
            await clearAnnexCredentials(absoluteOutput);
          }
          process.exit(1);
        }

        tracker.finish(getResult.filesDownloaded);
        if (getResult.outcome === "partial") {
          printPartialRetrieval(getResult);
        } else {
          console.log(chalk.green(`Data downloaded (${getResult.filesDownloaded} files)`));
        }
        printNoVerifyMismatches(getResult.noVerifyMismatches);
        if (noVerify) printNoVerifyNotice(getResult.unsizedFiles);
      }

      // --prune: drop annex objects that are no longer referenced by any branch
      // (typically files removed in the upstream version).
      if (options.update && options.prune) {
        spinner = ora("Pruning orphan annex objects...").start();
        const pruneResult = await dropUnusedAnnexObjects(absoluteOutput);
        if (pruneResult.success) {
          spinner.succeed(`Pruned ${pruneResult.dropped ?? 0} unused annex objects`);
        } else {
          spinner.warn(`Prune skipped: ${pruneResult.error}`);
        }
      }

      // Clear cached S3 credentials so future operations request fresh tokens
      if (s3Creds) {
        await clearAnnexCredentials(absoluteOutput);
      }

      // Step 6: Show completion info
      const localInfo = await getLocalDatasetInfo(absoluteOutput);

      console.log();
      const completionLabel = options.update
        ? "Update complete!"
        : options.resume
          ? "Resume complete!"
          : "Download complete!";
      console.log(chalk.green.bold(completionLabel));
      console.log();
      console.log(`  Location: ${chalk.cyan(absoluteOutput)}`);
      if (localInfo) {
        console.log(`  Files: ${localInfo.files}`);
        if (localInfo.size !== "unknown") {
          console.log(`  Size: ${localInfo.size}`);
        }
        if (localInfo.missingFiles > 0) {
          console.log(
            chalk.dim(
              `  Missing files: ${localInfo.missingFiles} (use 'git annex get' to download)`,
            ),
          );
        }
      }
      console.log();
      if (options.update) {
        console.log(
          chalk.dim("Note: --update fetches only the version diff. If a prior version was"),
        );
        console.log(
          chalk.dim("partially downloaded, run with --resume to fill any pre-existing gaps."),
        );
        console.log();
      }
      console.log(chalk.dim("To get additional data:"));
      console.log(chalk.dim(`  cd ${absoluteOutput} && git annex get <path>`));
    });
}

datasetCommand.addCommand(createDownloadCommand());

// Status command
datasetCommand
  .command("status")
  .alias("view")
  .description("Check status of a dataset (alias: view)")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option("--json", "Output as JSON for scripting")
  .addHelpText(
    "after",
    `
Description:
  Show detailed information about a NEMAR dataset including owner,
  creation date, GitHub repository, and DOI information.

Examples:
  $ nemar dataset status nm000104
  $ nemar dataset status nm000104 --json | jq '.concept_doi'`,
  )
  .action(async (datasetId, options) => {
    const spinner = ora(`Fetching dataset info for ${datasetId}...`).start();

    let datasetInfo: Dataset;
    try {
      datasetInfo = await getDataset(datasetId);
      spinner.stop();
    } catch (error) {
      // Same shape, same rule as `dataset clone` above: only a real 404 may be
      // called "not found".
      spinner.fail(datasetLookupFailure(error));
      if (error instanceof ApiError) {
        console.log(chalk.red(`  ${error.message}`));
      } else {
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }

    // JSON output
    if (options.json) {
      await writeJson(datasetInfo, 2);
      return;
    }

    // Human-readable output
    console.log();
    console.log(chalk.bold(`Dataset: ${datasetInfo.dataset_id}`));
    console.log();
    console.log(`  Name:        ${datasetInfo.name}`);
    console.log(`  Owner:       ${datasetInfo.owner_username}`);
    console.log(`  Status:      ${colorizeStatus(datasetInfo.status)}`);
    // Withdrawal is a separate axis from `status`, which stays "active", so it
    // has to be printed or the dataset reads as live. Directly under Status,
    // because that is the line a reader takes their answer from (#1048).
    if (datasetInfo.withdrawn_at) {
      const reason = datasetInfo.withdrawn_reason
        ? ` ${chalk.dim(`- ${datasetInfo.withdrawn_reason}`)}`
        : "";
      console.log(
        `  Withdrawn:   ${chalk.red(new Date(datasetInfo.withdrawn_at).toLocaleDateString())}${reason}`,
      );
    }
    // #1408: a separate axis from `status`, printed for the same reason
    // `Withdrawn:` is -- a reader who sees `public` and no authors would
    // otherwise conclude the record is incomplete rather than deliberately
    // blinded. The second line says what ends it, because that is the thing a
    // depositor actually needs to know next.
    if (datasetInfo.anonymous === 1) {
      console.log(`  Anonymous:   ${chalk.yellow("identity withheld until publication")}`);
      console.log(
        chalk.dim(
          "               Restore the real Authors in dataset_description.json," +
            " then 'nemar dataset publish request' without --anonymous.",
        ),
      );
      renderAnonymityVerdict(datasetInfo);
    }
    console.log(`  Created:     ${new Date(datasetInfo.created_at).toLocaleDateString()}`);

    if (datasetInfo.description) {
      console.log(`  Description: ${datasetInfo.description}`);
    }

    // An anonymous deposit's repository is private, so printing its URL offers
    // a link that 404s and discloses that a repo exists under a predictable
    // name. The Anonymous line above already explains the absence.
    if (datasetInfo.github_repo && datasetInfo.anonymous !== 1) {
      console.log(`  GitHub:      https://github.com/${datasetInfo.github_repo}`);
    }

    if (datasetInfo.concept_doi) {
      // A withdrawn dataset's DOI resolves to a registrar tombstone, not the
      // dataset. Printing it as a bare link invites the reader to follow it and
      // conclude the dataset is fine.
      const doiUrl = `https://doi.org/${datasetInfo.concept_doi}`;
      if (datasetInfo.anonymous === 1) {
        // An anonymous release's identifier is RESERVED: pre-registered, not
        // advertised, and it does not resolve. Printing it as a bare link is
        // the same trap the withdrawn case below avoids, and worse here -- a
        // depositor mid-submission would cite it and their reviewers would get
        // a dead link, in the one situation this feature exists to serve. The
        // citable thing is the landing page, which resolves and says why the
        // dataset has no authors.
        console.log(`  DOI:         ${chalk.dim(doiUrl)} ${chalk.yellow("(reserved)")}`);
        console.log(`  Cite:        ${datasetLandingUrl(datasetInfo.dataset_id)}`);
      } else {
        console.log(
          datasetInfo.withdrawn_at
            ? `  DOI:         ${chalk.dim(doiUrl)} ${chalk.red("(tombstoned)")}`
            : `  DOI:         ${doiUrl}`,
        );
      }
    }

    // #970: surface-but-visible -- only shout when data is verified incomplete;
    // complete/not-yet-audited stay silent (mirrors the list table's Data column).
    if (datasetInfo.data_complete === 0) {
      // A withdrawn dataset's content is 0-byte BY DESIGN, so the integrity
      // sweep has nothing to find. Pointing an operator at it here is the exact
      // false lead #1048 opened with: a withdrawal cohort read as a data loss
      // incident because every surface described it as broken rather than gone.
      console.log(
        datasetInfo.withdrawn_at
          ? `  Data:        ${chalk.dim("removed as part of the withdrawal")}`
          : `  Data:        ${chalk.red("incomplete")} ${chalk.dim("(some files failed to upload; see `nemar admin fleet sweep data-integrity`)")}`,
      );
    }

    console.log();
    if (datasetInfo.withdrawn_at) {
      // Offering the download hint here would send the reader after content
      // that was deliberately removed.
      console.log(chalk.dim("This dataset was withdrawn; its content is no longer available."));
    } else {
      console.log(chalk.dim("To download this dataset:"));
      console.log(chalk.dim(`  nemar dataset download ${datasetId}`));
    }
  });

/**
 * If datasetId is an OpenNeuro ds ID, check whether NEMAR has a copy and
 * prompt the user to use it. Returns the NEMAR dataset_id if accepted,
 * the original datasetId for non-OpenNeuro IDs, or null if the user
 * declined (meaning the caller should fall back to OpenNeuro download).
 */
async function resolveOpenNeuroId(datasetId: string): Promise<string | null> {
  if (!isOpenNeuroDatasetId(datasetId)) {
    return datasetId;
  }

  // Only catch network/API errors; let prompt errors (Ctrl+C) propagate
  let resolved: Awaited<ReturnType<typeof resolveSourceId>> | null = null;
  try {
    resolved = await resolveSourceId(datasetId);
  } catch (err) {
    console.log(chalk.dim(`Could not check NEMAR availability: ${(err as Error).message}`));
    return null;
  }

  if (!resolved?.found || !resolved.dataset_id) {
    return null;
  }

  console.log();
  console.log(
    chalk.green(`This dataset is available on NEMAR as ${chalk.bold(resolved.dataset_id)}`),
  );
  console.log(chalk.dim("NEMAR provides git-annex version tracking and selective file download."));

  const { useNemarBackend } = await inquirer.prompt([
    {
      type: "confirm",
      name: "useNemarBackend",
      message: `Download from NEMAR (${resolved.dataset_id}) instead of OpenNeuro?`,
      default: true,
    },
  ]);

  return useNemarBackend ? resolved.dataset_id : null;
}

/**
 * Colorize dataset status for display
 */
function colorizeStatus(status: string): string {
  switch (status.toLowerCase()) {
    case "published":
      return chalk.green(status);
    case "active":
      return chalk.blue(status);
    case "archived":
      return chalk.dim(status);
    case "pending":
      return chalk.yellow(status);
    default:
      return status;
  }
}

// Shared logic for rendering dataset tables
function renderDatasetTable(
  datasets: Dataset[],
  pagination: { limit: number; offset: number; totalCount: number },
) {
  const { offset, totalCount } = pagination;
  const pageStart = offset + 1;
  const pageEnd = offset + datasets.length;
  const pageInfo =
    totalCount > datasets.length ? `${pageStart}-${pageEnd} of ${totalCount}` : `${totalCount}`;

  console.log();
  console.log(chalk.bold(`Datasets (${pageInfo}):`));
  console.log();

  const getId = (d: Dataset) => d.dataset_id || (d as unknown as { id?: string }).id || "";
  const idWidth = Math.max(10, ...datasets.map((d) => getId(d).length));
  const nameWidth = Math.min(30, Math.max(10, ...datasets.map((d) => d.name.length)));
  const modWidth = 10;
  const subjWidth = 8;
  const ownerWidth = Math.max(8, ...datasets.map((d) => (d.owner_username || "-").length));

  const dataWidth = 10;
  const header = [
    "ID".padEnd(idWidth),
    "Name".padEnd(nameWidth),
    "Modality".padEnd(modWidth),
    "Subj".padEnd(subjWidth),
    "HED".padEnd(3),
    "Data".padEnd(dataWidth),
    "Owner".padEnd(ownerWidth),
    "Status",
  ].join("  ");
  console.log(chalk.dim(header));
  console.log(chalk.dim("-".repeat(header.length)));

  for (const dataset of datasets) {
    const id = getId(dataset);
    const name =
      dataset.name.length > nameWidth
        ? `${dataset.name.substring(0, nameWidth - 3)}...`
        : dataset.name;
    const modality = (dataset.modalities || "").substring(0, modWidth);
    const subjects = dataset.participants ? String(dataset.participants) : "-";
    const owner = dataset.owner_username || "-";

    const visLabel = dataset.visibility === "public" ? chalk.green("pub") : chalk.yellow("prv");

    let idDisplay: string;
    if (dataset.source_type === "catalog") {
      // Catalog-only: dim to indicate not on GitHub
      idDisplay = chalk.dim(id.padEnd(idWidth));
    } else {
      idDisplay = chalk.cyan(id.padEnd(idWidth));
    }

    const nameDisplay = dataset.source_type === "catalog" ? chalk.dim(name) : name;

    const row = [
      idDisplay,
      nameDisplay.padEnd(
        nameWidth + (dataset.source_type === "catalog" ? chalk.dim("").length : 0),
      ),
      modality.padEnd(modWidth),
      subjects.padEnd(subjWidth),
      // Pad the plain text BEFORE colorizing so ANSI codes don't break alignment.
      dataset.has_hed === 1 ? chalk.magenta("HED".padEnd(3)) : chalk.dim("-".padEnd(3)),
      // #970: surface-but-visible -- only flag the broken case (incomplete);
      // complete/not-yet-audited both render blank, mirroring the HED column's
      // "only shout when there's something to see" convention.
      dataset.data_complete === 0
        ? chalk.red("incomplete".padEnd(dataWidth))
        : "".padEnd(dataWidth),
      owner.padEnd(ownerWidth),
      visLabel,
    ].join("  ");
    console.log(row);
  }

  console.log();
  // Pagination footer
  if (totalCount > pageEnd) {
    const currentPage = Math.floor(offset / pagination.limit) + 1;
    const totalPages = Math.ceil(totalCount / pagination.limit);
    console.log(
      chalk.dim(
        `Page ${currentPage}/${totalPages}. Next: nemar dataset list --page ${currentPage + 1}`,
      ),
    );
  }
  console.log(
    chalk.dim(
      `  * = not synced to nemar.org    ${chalk.dim("dim")} = catalog-only (not on GitHub)`,
    ),
  );
  console.log(chalk.dim("For details: nemar dataset status <dataset-id>"));
  console.log(chalk.dim("Search: nemar dataset search <query>"));
}

/**
 * Column layout for `nemar dataset search`'s result table (epic #1144 phase
 * 6, issue #1150, D4). Derives widths from the terminal width, shrinking the
 * name column first and then dropping the least load-bearing columns (HED,
 * then Subj, then Modality) in that order before the row would otherwise
 * overflow -- but never touching `idWidth`: the id is what the user copies
 * into their next command, so it is never truncated at any width, even if
 * every other column has already been dropped and the row still overflows.
 */
export interface SearchColumnPlan {
  idWidth: number;
  nameWidth: number;
  modWidth: number;
  subjWidth: number;
  showModality: boolean;
  showSubj: boolean;
  showHed: boolean;
}

const SEARCH_MAX_NAME_WIDTH = 35;
const SEARCH_MIN_NAME_WIDTH = 8;
const SEARCH_FLOOR_NAME_WIDTH = 4;
const SEARCH_MOD_WIDTH = 10;
const SEARCH_SUBJ_WIDTH = 6;
const SEARCH_HED_WIDTH = 3;
const SEARCH_COLUMN_GAP = 2;
/** Fallback terminal width (#1150 D4): `process.stdout.columns` is
 *  `undefined` for piped/non-TTY output, which is the common case for a
 *  scripted or redirected invocation. */
export const SEARCH_DEFAULT_COLUMNS = 80;

/**
 * Plan the search table's column widths for a given terminal width. Never
 * throws (#1150 D7): a non-finite or non-positive `columns` (a terminal
 * capability probe gone wrong) falls back to {@link SEARCH_DEFAULT_COLUMNS}
 * rather than producing a degenerate or negative-width layout.
 */
export function planSearchColumns(
  results: Pick<DatasetSearchResult, "id" | "name">[],
  columns: number,
): SearchColumnPlan {
  const safeColumns =
    Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : SEARCH_DEFAULT_COLUMNS;
  const idWidth = Math.max(10, ...results.map((r) => r.id.length));
  let nameWidth = Math.min(
    SEARCH_MAX_NAME_WIDTH,
    Math.max(10, ...results.map((r) => r.name.length)),
  );
  let showModality = true;
  let showSubj = true;
  let showHed = true;

  const totalWidth = (): number => {
    let width = idWidth + SEARCH_COLUMN_GAP + nameWidth;
    if (showModality) width += SEARCH_COLUMN_GAP + SEARCH_MOD_WIDTH;
    if (showSubj) width += SEARCH_COLUMN_GAP + SEARCH_SUBJ_WIDTH;
    if (showHed) width += SEARCH_COLUMN_GAP + SEARCH_HED_WIDTH;
    return width;
  };

  while (totalWidth() > safeColumns && nameWidth > SEARCH_MIN_NAME_WIDTH) nameWidth--;
  if (totalWidth() > safeColumns && showHed) showHed = false;
  if (totalWidth() > safeColumns && showSubj) showSubj = false;
  if (totalWidth() > safeColumns && showModality) showModality = false;
  // Extremely narrow terminals: shrink further rather than drop the name
  // column entirely -- id + name is the minimum a search result is legible
  // by.
  while (totalWidth() > safeColumns && nameWidth > SEARCH_FLOOR_NAME_WIDTH) nameWidth--;

  return {
    idWidth,
    nameWidth,
    modWidth: SEARCH_MOD_WIDTH,
    subjWidth: SEARCH_SUBJ_WIDTH,
    showModality,
    showSubj,
    showHed,
  };
}

/**
 * Render `nemar dataset search`'s human-readable result table as an array
 * of lines (epic #1144 phase 6, issue #1150). No `Score` column (D1: RRF
 * score is a ranking artefact on a scale the CLI's old 0.8/0.5 thresholds
 * never matched -- row order already encodes relevance).
 *
 * The README snippet line is opt-in via `options.snippets` (owner decision
 * 2026-09-03, superseding #1150 D2's default): it was always-on under
 * #1150/#1174, but a dim snippet under every row made the table slower to
 * scan for a human and noisier for an agent caller, so the compact
 * id/name/modality/subj/hed row is the default again and `--verbose` on the
 * `search` command turns snippets back on (no `-v` short alias -- see
 * `searchVerboseRequested`'s doc comment for why). This does not touch D1
 * (Score stays dropped) or the sanitisation in `src/lib/render/snippet.ts`,
 * which still applies whenever a snippet line is rendered. When enabled, a
 * snippet line follows its row only when one comes back from the API; a row
 * without one leaves no blank line behind.
 *
 * Row CONTENT rendering is fault-isolated (#1150 D7): a malformed
 * `modalities` or `snippet` on one result degrades that row to its plainest
 * safe form rather than aborting the whole table -- the dataset list the
 * user asked for is the deliverable, the decoration is not allowed to take
 * it down.
 *
 * The scope is narrower than "per-row" first reads, and the difference is
 * worth knowing (#1174 review): `planSearchColumns` runs ONCE over the whole
 * result set before the per-row try/catch, so a malformed `id` or `name`
 * throws out of this function entirely. That is caught one level up by the
 * command's own fallback to a plain id/name listing. The command still never
 * fails, which is D7's actual guarantee -- but in that case every row loses
 * its full rendering, not just the offending one.
 */
export function renderSearchResultLines(
  results: DatasetSearchResult[],
  columns: number,
  options: { snippets?: boolean } = {},
): string[] {
  const { snippets = false } = options;
  const plan = planSearchColumns(results, columns);
  const lines: string[] = [];

  const headerParts = ["ID".padEnd(plan.idWidth), "Name".padEnd(plan.nameWidth)];
  if (plan.showModality) headerParts.push("Modality".padEnd(plan.modWidth));
  if (plan.showSubj) headerParts.push("Subj".padEnd(plan.subjWidth));
  if (plan.showHed) headerParts.push("HED".padEnd(SEARCH_HED_WIDTH));
  const header = headerParts.join("  ");
  lines.push(theme.muted(header));
  lines.push(theme.muted("-".repeat(header.length)));

  for (const result of results) {
    try {
      const name =
        result.name.length > plan.nameWidth
          ? `${result.name.substring(0, plan.nameWidth - 3)}...`
          : result.name;

      const rowParts = [theme.id(result.id.padEnd(plan.idWidth)), name.padEnd(plan.nameWidth)];
      if (plan.showModality) {
        rowParts.push(
          truncateTokenList(result.modalities || "-", plan.modWidth).padEnd(plan.modWidth),
        );
      }
      if (plan.showSubj) {
        rowParts.push(
          (result.participants ? String(result.participants) : "-").padEnd(plan.subjWidth),
        );
      }
      if (plan.showHed) {
        rowParts.push(result.has_hed === 1 ? theme.metric("HED") : theme.muted("-"));
      }
      lines.push(rowParts.join("  "));

      // Opt-in only (owner decision 2026-09-03): the snippet line is skipped
      // entirely unless the caller asked for it via `--verbose`, which maps
      // to `options.snippets`. See the function doc comment above.
      if (snippets) {
        // Defence-in-depth beyond renderSnippetLine's own guard (#1150 D7):
        // a snippet that fails to render costs this row its garnish, never
        // the row itself, never the rest of the table.
        //
        // This layer is DOUBLY masked and no test can see it (#1174 review):
        // renderSnippetLine already cannot throw for any input reachable
        // here, and if it somehow did, the per-row catch below would handle
        // it with the same visible outcome. Kept because the cost is a
        // try/catch and the failure it guards against is a search silently
        // losing rows, but do not mistake the passing suite for proof that
        // it does anything.
        let snippetLine: string | null = null;
        try {
          snippetLine = renderSnippetLine(result.snippet);
        } catch {
          snippetLine = null;
        }
        if (snippetLine) lines.push(`    ${snippetLine}`);
      }
    } catch {
      // A single malformed row must not take down the rest of the table
      // (#1150 D7) -- fall back to the two fields that matter most: the id
      // the user copies onward, and the name that tells them what it is.
      lines.push(`${result.id ?? "?"}  ${result.name ?? "?"}`);
    }
  }

  return lines;
}

/**
 * Validate `--license` tiers up front, shared by `list` and `search` (epic
 * #1144 phase 4, #1148, D4/D6). The API tolerantly drops unknown tokens (so
 * the website degrades gracefully), which would silently return an
 * unfiltered list on a CLI typo -- so fail fast here instead, against the
 * SAME `LICENSE_TIERS` the backend classifies with (shared/license-tiers.ts,
 * #653) rather than a second hand-maintained copy.
 */
function validateLicenseTiersOrExit(license: string | undefined): void {
  if (!license) return;
  const bad = license
    .split(",")
    .map((t: string) => t.trim().toLowerCase())
    .filter((t: string) => t && !(LICENSE_TIERS as readonly string[]).includes(t));
  if (bad.length > 0) {
    console.log(chalk.red(`Error: invalid license tier(s): ${bad.join(", ")}`));
    console.log(`Valid tiers: ${LICENSE_TIERS.join(", ")}`);
    process.exit(1);
  }
}

/**
 * Build the wire-ready facet query params from a command's parsed options,
 * or print an error and exit 1 -- before any network call (epic #1144 phase
 * 4, #1148, D3). Shared by `list` and `search` so a bad `--subjects 100xyz`
 * behaves identically on both. `buildFacetParams`/`FacetEnumCliError` live in
 * lib/facet-options.ts, which never calls `process.exit` itself (see that
 * file's header and lib/cli-output.ts's) -- owning the exit is this command
 * module's job, same as the license-tier check above.
 */
function parseFacetOptionsOrExit(options: Record<string, unknown>): Record<string, string> {
  try {
    return buildFacetParams(options);
  } catch (err) {
    if (err instanceof RangeParseError) {
      console.log(chalk.red(`Error: ${err.message}`));
      console.log(chalk.dim(RANGE_FORMS_HELP));
    } else if (err instanceof FacetEnumCliError) {
      console.log(chalk.red(`Error: ${err.message}`));
    } else {
      throw err;
    }
    process.exit(1);
  }
}

// List command
const listCommand = datasetCommand
  .command("list")
  .description("List datasets on NEMAR (full catalog)")
  .option("--mine", "List only your datasets (both private and public)")
  .option("--owner <username>", "List datasets owned by a specific user")
  .option("--search <query>", "Search by name, description, authors, or tasks")
  .option("--modality <type>", MODALITY_FILTER_CLI_HELP)
  .option("--author <name>", "Filter by author name")
  .option("--task <name>", "Filter by task name")
  .option(
    "--license <tiers>",
    "Filter by license tier(s), comma-separated: public, attribution, sharealike, noncommercial, noderiv, unknown",
  )
  .option("--doi", "Show only datasets with DOIs")
  .option("--hed", "Show only datasets with HED annotations")
  .option("--has-zarr", "Show only datasets with a ready Zarr copy (#1062)")
  .option(
    "--has-zarr-verified",
    "Show only datasets whose Zarr copy passed fidelity verification (#1068)",
  )
  .option("--complete", "Show only datasets verified data-complete (#970)")
  .option("--recent [days]", "Show recently published datasets")
  .addOption(
    new Option("--sort <order>", "Sort order")
      .choices(["newest", "oldest", "name", "participants", "size", "citations"])
      .default("newest"),
  )
  .option(
    "--include-unknown",
    "Include datasets with an unknown value for the active facet filter(s)",
  )
  .option("--json", "Output as JSON for scripting")
  .option("-n, --limit <n>", "Results per page (default: 20, max: 200)", "20")
  .option("--page <n>", "Page number (starts at 1)")
  .option("--offset <n>", "Skip this many results (alternative to --page)")
  .option("--all", "Show all results (up to 200)");
// Epic #1144 phase 4 (#1148), D1: one registered flag per declared facet
// (shared/facets.ts), generated rather than 20 hand-written .option() calls.
addFacetOptions(listCommand);
listCommand
  .addHelpText(
    "after",
    `
Description:
  Lists the full NEMAR catalog, including legacy datasets from nemar.org
  and datasets managed via nemar-cli. Shows 20 results per page by default.
  Run 'nemar dataset list --help' for the full list of facet filters
  (--subjects, --channels, --age, --source, ...).

  With --mine: shows only YOUR datasets (requires authentication).
  With --owner <username>: shows datasets owned by a specific user.

Pagination:
  -n, --limit <n>    Results per page (default: 20, max: 200)
  --page <n>         Page number (e.g., --page 2 for results 21-40)
  --offset <n>       Skip N results (e.g., --offset 40 for results 41+)
  --all              Show all results (up to 200)

Display Indicators:
  ${chalk.cyan("cyan ID")}     Managed dataset (on GitHub)
  ${chalk.dim("dim ID")}      Catalog-only (nemar.org, not on GitHub)
  ${chalk.yellow("*")}           On GitHub but not synced to nemar.org
  ${chalk.red("!")}           Sync to nemar.org failed

Examples:
  $ nemar dataset list                         # First 20 datasets
  $ nemar dataset list --page 2                # Next 20 datasets
  $ nemar dataset list -n 50                   # 50 per page
  $ nemar dataset list --all                   # All results (up to 200)
  $ nemar dataset list --mine                  # Your datasets
  $ nemar dataset list --owner yahya           # Datasets by 'yahya'
  $ nemar dataset list --modality eeg          # EEG datasets only
  $ nemar dataset list --license public,attribution  # Permissive licenses
  $ nemar dataset list --search "motor"        # Search by keyword
  $ nemar dataset list --doi --sort size       # Published, by size
  $ nemar dataset list --subjects 20..50 --age 18..  # Facet filters
  $ nemar dataset search "resting state EEG"   # Semantic search`,
  )
  .action(async (options) => {
    if (options.mine && options.owner) {
      console.log(chalk.red("Error: --mine and --owner cannot be used together"));
      console.log("Use --mine for your datasets, or --owner <username> for another user's.");
      process.exit(1);
    }

    if (options.mine) requireAuth();

    validateLicenseTiersOrExit(options.license);
    // Epic #1144 phase 4 (#1148), D3: every facet range/enum is parsed and
    // validated here, client-side, before the spinner (and therefore before
    // any network call) starts below.
    const facets = parseFacetOptionsOrExit(options);

    // Parse pagination
    const limit = options.all ? 200 : Math.min(Number.parseInt(options.limit, 10) || 20, 200);
    let offset = 0;
    if (options.page) {
      const page = Math.max(Number.parseInt(options.page, 10) || 1, 1);
      offset = (page - 1) * limit;
    } else if (options.offset) {
      offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    }

    const spinner = ora("Fetching datasets...").start();

    let response: DatasetsListResponse;
    try {
      response = await listDatasets({
        mine: !!options.mine,
        search: options.search,
        modality: options.modality,
        author: options.author,
        task: options.task,
        license: options.license,
        hasDoi: !!options.doi,
        hasHed: !!options.hed,
        hasZarr: !!options.hasZarr,
        hasZarrVerified: !!options.hasZarrVerified,
        dataComplete: !!options.complete,
        recent: options.recent ? Number.parseInt(options.recent, 10) || 30 : undefined,
        sort: options.sort,
        limit,
        offset,
        owner: options.owner,
        facets,
        includeUnknown: !!options.includeUnknown,
      });
      spinner.stop();
    } catch (error) {
      spinner.fail("Failed to fetch datasets");
      if (error instanceof ApiError) {
        console.log(chalk.red(`  ${error.message}`));
      } else {
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }

    const datasets = response.datasets;
    const totalCount = response.total_count ?? response.count;

    if (options.json) {
      await writeJson(
        {
          datasets,
          total_count: totalCount,
          limit,
          offset,
          fallback: response.fallback,
          warning: response.warning,
          excluded_unknown: response.excluded_unknown,
          excluded_unknown_by_facet: response.excluded_unknown_by_facet,
        },
        2,
      );
      // Epic #1144 phase 5b (#1149), D3: fire-and-forget, after output is
      // rendered, never awaited -- this list call just proved the API is
      // reachable, so refreshing the completion cache costs one extra
      // request on a path that already made one.
      triggerOpportunisticRefresh();
      return;
    }

    // Surface backend degradation (catalog/FTS/consolidation column unavailable):
    // filters were NOT applied and catalog datasets are missing, so the result is
    // not what was asked for. Make it loud rather than a silent unfiltered list (#646).
    if (response.warning) {
      console.log(chalk.yellow(`\n⚠ ${response.warning}`));
    }

    // Epic #1144 phase 4 (#1148), D5: reported on stderr (not part of the
    // rendered table/JSON on stdout) and only when at least one facet
    // actually excluded something. Always attributed per facet -- the
    // backend computes excluded_unknown_by_facet in the same query.
    if (response.excluded_unknown !== undefined && response.excluded_unknown > 0) {
      console.error(
        chalk.dim(
          formatExcludedUnknownNote(
            response.excluded_unknown,
            response.excluded_unknown_by_facet ?? {},
          ),
        ),
      );
    }

    if (datasets.length === 0) {
      console.log();
      if (options.mine) {
        console.log(chalk.yellow("You don't have any datasets yet."));
        console.log(chalk.dim("Create one with: nemar dataset upload <path>"));
      } else if (options.owner) {
        console.log(chalk.yellow(`No datasets found for user '${options.owner}'.`));
      } else if (
        options.search ||
        options.modality ||
        options.author ||
        options.hed ||
        options.complete ||
        options.license ||
        options.task
      ) {
        console.log(chalk.yellow("No datasets match your filters."));
        console.log(chalk.dim("Try broader search terms or remove filters."));
      } else {
        console.log(chalk.yellow("No datasets found."));
      }
      // #1744: a whole-token filter returns nothing for a partial name, which
      // looks the same as an empty catalog; say what the values are.
      if (options.modality) console.log(chalk.dim(MODALITY_VOCABULARY_NOTE));
      triggerOpportunisticRefresh();
      return;
    }

    renderDatasetTable(datasets, { limit, offset, totalCount });
    triggerOpportunisticRefresh();
  });

// Search command (semantic search via Vectorize)
const searchCommand = datasetCommand
  .command("search <query>")
  .description("Search datasets using semantic matching")
  .option("--modality <type>", MODALITY_FILTER_CLI_HELP)
  .option("--author <name>", "Filter by author name")
  .option("--task <name>", "Filter by task name")
  .option(
    "--license <tiers>",
    "Filter by license tier(s), comma-separated: public, attribution, sharealike, noncommercial, noderiv, unknown",
  )
  .option("--doi", "Show only datasets with DOIs")
  .option("--hed", "Show only datasets with HED annotations")
  .option("--has-zarr", "Show only datasets with a ready Zarr copy (#1062)")
  .option(
    "--has-zarr-verified",
    "Show only datasets whose Zarr copy passed fidelity verification (#1068)",
  )
  .option("--complete", "Show only datasets verified data-complete (#970)")
  .option("--recent [days]", "Show recently published datasets")
  .option(
    "--include-unknown",
    "Include datasets with an unknown value for the active facet filter(s)",
  )
  // No `-v` alias: the root program binds `-v` to `--version` (`src/index.ts`), and a root flag
  // typed after a subcommand that does not declare it still reaches the root (#1220,
  // hoistRootOptions in lib/argv-shadowing.ts), so `nemar dataset search foo -v` prints the version.
  .option("--verbose", "Show a README snippet under each result (off by default)")
  .option("--json", "Output as JSON for scripting")
  .option("--limit <n>", "Limit results (default: 20)", "20");

/**
 * Whether `--verbose` was passed to `nemar dataset search`, in either place it can be typed.
 *
 * After `search` it is this command's own option (the root reads its options only before the
 * subcommand name, #1220). Before `search` (`nemar --verbose dataset search foo`) it is the root's
 * global `--verbose`, which `options.verbose` never sees. `optsWithGlobals()` merges
 * `searchCommand -> datasetCommand -> program`, so it reads both.
 */
function searchVerboseRequested(): boolean {
  return !!searchCommand.optsWithGlobals().verbose;
}
// Epic #1144 phase 4 (#1148), D1/D6: same declared facet table `list` uses,
// so a facet or legacy filter fixed on the backend is reachable from search
// too instead of drifting behind list's flag set.
addFacetOptions(searchCommand);
searchCommand
  .addHelpText(
    "after",
    `
Description:
  Searches the NEMAR dataset catalog by meaning. Unlike --search on the list
  command (which uses exact text matching), this uses AI embeddings and a
  relevance judgment to find datasets that answer what you describe. The
  free-text query is always the <query> argument -- this command has no
  --search flag.

  Describe what you want in a few words. A phrase returns only the datasets
  judged to answer it, so a short list is a real answer, not a gap; a single
  word lists the datasets that mention it (up to 300). Words found in over a
  quarter of datasets ("study") do not decide a match, and a modality you
  name ("sleep eeg") puts datasets with that modality first. A word no dataset contains is
  replaced by a catalog word one typo away, and the command says so.

  Accepts the same license/author/task/doi/complete/recent filters and facet
  flags (--subjects, --age, --source, ...) as 'nemar dataset list --help'.

  For example, "brain signals during sleep" will match datasets about
  "EEG recordings in sleep studies" even if those exact words don't appear.

Examples:
  $ nemar dataset search "motor imagery EEG"
  $ nemar dataset search "resting state" --modality eeg
  $ nemar dataset search "sleep spindles" --json
  $ nemar dataset search "motor imagery" --license public --subjects 10..
  $ nemar dataset search "P300 oddball" --verbose      # Show README snippets`,
  )
  .action(async (query: string, options) => {
    validateLicenseTiersOrExit(options.license);
    // Epic #1144 phase 4 (#1148), D3: parsed and validated before the
    // spinner (and therefore before any network call) starts below.
    const facets = parseFacetOptionsOrExit(options);

    const spinner = ora("Searching datasets...").start();

    try {
      const response = await searchDatasets(query, {
        modality: options.modality,
        hasHed: !!options.hed,
        hasZarr: !!options.hasZarr,
        hasZarrVerified: !!options.hasZarrVerified,
        limit: Number.parseInt(options.limit, 10),
        author: options.author,
        task: options.task,
        license: options.license,
        hasDoi: !!options.doi,
        dataComplete: !!options.complete,
        recent: options.recent ? Number.parseInt(options.recent, 10) || 30 : undefined,
        facets,
        includeUnknown: !!options.includeUnknown,
      });
      spinner.stop();

      if (options.json) {
        await writeJson(response, 2);
        triggerOpportunisticRefresh();
        return;
      }

      // Surface backend degradation (#1145 review I1: a count-query failure
      // falls back to a page-derived lower bound rather than 500ing), same
      // vocabulary and treatment as the list command's `response.warning`.
      if (response.warning) {
        console.log(theme.warn(`\n⚠ ${response.warning}`));
      }

      if (response.modality_boost?.length) {
        console.log(theme.muted(`\nListing ${response.modality_boost.join(", ")} datasets first.`));
      }

      // A word no dataset contains was replaced by a catalog word one typo away
      // (backend search-spelling.ts). Say what was searched, so a wrong guess
      // is visible rather than a mystery.
      if (response.corrected_query) {
        console.log(
          theme.muted(`\nShowing results for "${response.corrected_query}" instead of "${query}".`),
        );
      }

      // Epic #1144 phase 4 (#1148), D5: same stderr-only, count-gated,
      // always-attributed note as the list command.
      if (response.excluded_unknown !== undefined && response.excluded_unknown > 0) {
        console.error(
          theme.muted(
            formatExcludedUnknownNote(
              response.excluded_unknown,
              response.excluded_unknown_by_facet ?? {},
            ),
          ),
        );
      }

      if (response.results.length === 0) {
        console.log();
        console.log(theme.warn("No datasets match your search."));
        console.log(
          theme.muted("Try different search terms or use 'nemar dataset list' for browsing."),
        );
        if (options.modality) console.log(theme.muted(MODALITY_VOCABULARY_NOTE));
        triggerOpportunisticRefresh();
        return;
      }

      console.log();
      console.log(
        theme.label(
          `Search results for "${query}" (${response.results.length} found, ${response.method}):`,
        ),
      );
      console.log();

      // Terminal-capability probe: never throws, never yields a degenerate
      // width (#1150 D4/D7). `process.stdout.columns` is `undefined` for
      // piped/non-TTY stdout -- the common case for a scripted invocation --
      // in which case the table lays out for SEARCH_DEFAULT_COLUMNS (80).
      let columns = SEARCH_DEFAULT_COLUMNS;
      try {
        const raw = process.stdout.columns;
        if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
          columns = Math.floor(raw);
        }
      } catch {
        columns = SEARCH_DEFAULT_COLUMNS;
      }

      try {
        for (const line of renderSearchResultLines(response.results, columns, {
          snippets: searchVerboseRequested(),
        })) {
          console.log(line);
        }
      } catch (renderErr) {
        // Presentation must never fail a command that already has its data
        // (#1150 D7): the search succeeded and `response.results` is real:
        // a bug in the table renderer degrades to the simplest possible
        // listing, not to "Search failed".
        if (process.env.VERBOSE) {
          console.error(
            theme.muted(
              `[search] table rendering failed, falling back to a plain list: ${
                renderErr instanceof Error ? renderErr.message : String(renderErr)
              }`,
            ),
          );
        }
        for (const result of response.results) {
          console.log(`${result.id}  ${result.name}`);
        }
      }

      console.log();
      console.log(theme.muted("For details: nemar dataset status <dataset-id>"));
      triggerOpportunisticRefresh();
    } catch (error) {
      spinner.fail("Search failed");
      if (error instanceof ApiError) {
        console.log(chalk.red(`  ${error.message}`));
      } else {
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

// Release command - create a version bump PR
datasetCommand
  .command("release")
  .description("Create a version bump PR for a dataset")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option("--type <type>", "Bump type: patch, minor, or major")
  .option("--version <version>", "Explicit version (e.g., 2.0.0)")
  .option("--dir <path>", "Use existing local clone instead of cloning")
  .option("--monitor", "Watch CI checks and offer to merge")
  .option(YES_OPTION, YES_DESCRIPTION)
  .addHelpText(
    "after",
    `
Description:
  Create a pull request that bumps the dataset version in
  dataset_description.json. The PR triggers CI checks (BIDS validation,
  version check). Once the dataset has been published, a merge tags the
  release and publishes a version DOI (if a concept DOI exists). Before
  first publication, publication itself tags the version it publishes.

Examples:
  $ nemar dataset release nm000104 --type patch
  $ nemar dataset release nm000104 --version 2.0.0
  $ nemar dataset release nm000104                   # interactive prompt`,
  )
  .action(
    async (
      datasetId: string,
      options: {
        type?: string;
        version?: string;
        dir?: string;
        monitor?: boolean;
        yes?: boolean;
      },
    ) => {
      requireAuth();

      await checkPrerequisitesForCommand("release");

      // Fetch dataset info
      const infoSpinner = ora("Fetching dataset info...").start();
      let dataset: Dataset;
      try {
        dataset = await getDataset(datasetId);
        infoSpinner.succeed(`Dataset: ${dataset.name || datasetId}`);
      } catch (error) {
        if (error instanceof ApiError) {
          infoSpinner.fail(error.message);
        } else {
          infoSpinner.fail("Failed to fetch dataset");
        }
        process.exit(1);
      }

      if (!dataset.github_repo) {
        console.log(chalk.red("Error: Dataset has no GitHub repository"));
        process.exit(1);
      }

      // Fetch version history (required for correct version bumping)
      let currentVersion: string;
      try {
        const history = await getVersionHistory(datasetId);
        // Backend returns the canonical vX.Y.Z tag; strip the leading v so the
        // printed version and the PR body read as bare semvers (the release tag
        // line re-adds it). Downstream bump logic strips the v regardless.
        currentVersion = toBareVersion(history.current_version);
        console.log(`  Current version: ${chalk.cyan(currentVersion)}`);
        if (history.versions.length > 0) {
          console.log(`  Version DOIs: ${history.versions.length}`);
          for (const v of history.versions.slice(0, 3)) {
            console.log(`    ${v.version} - ${chalk.dim(v.doi)}`);
          }
          if (history.versions.length > 3) {
            console.log(chalk.dim(`    ... and ${history.versions.length - 3} more`));
          }
        }
      } catch (err) {
        const detail = err instanceof ApiError ? `${err.statusCode}: ${err.message}` : String(err);
        console.log(chalk.red(`Error: Could not fetch version history (${detail})`));
        console.log("  Cannot determine current version. Ensure the backend is reachable.");
        process.exit(1);
      }

      // Determine new version
      let newVersion: string;
      // `!== undefined`, not truthiness: an empty --version= is a version the
      // user gave and got wrong, not a flag they left out.
      if (options.version !== undefined) {
        if (!isValidStableVersion(options.version)) {
          console.log(chalk.red(`Error: Invalid version: ${options.version}`));
          console.log("  Expected format: X.Y.Z (e.g., 2.0.0)");
          process.exit(1);
        }
        newVersion = toBareVersion(options.version);
      } else if (options.type) {
        const bumpType = options.type as "patch" | "minor" | "major";
        if (!["patch", "minor", "major"].includes(bumpType)) {
          console.log(chalk.red(`Error: Invalid bump type: ${options.type}`));
          console.log("  Expected: patch, minor, or major");
          process.exit(1);
        }
        newVersion = bumpVersion(currentVersion, bumpType);
      } else {
        // Interactive prompt
        const parsed = parseVersion(currentVersion);
        if (!parsed) {
          console.log(chalk.red(`Error: Cannot parse current version: ${currentVersion}`));
          process.exit(1);
        }

        const choices = [
          {
            name: `patch  ${currentVersion} -> ${bumpVersion(currentVersion, "patch")}`,
            value: "patch",
          },
          {
            name: `minor  ${currentVersion} -> ${bumpVersion(currentVersion, "minor")}`,
            value: "minor",
          },
          {
            name: `major  ${currentVersion} -> ${bumpVersion(currentVersion, "major")}`,
            value: "major",
            // A mirror's major is an upstream re-pull's (ADR 0111); the check below refuses it too.
            ...(isMirror(datasetId, dataset.source)
              ? { disabled: "a mirror's major is an upstream re-pull (nemar admin repull plan)" }
              : {}),
          },
          { name: "custom version", value: "custom" },
        ];

        const { bumpType } = await inquirer.prompt([
          {
            type: "list",
            name: "bumpType",
            message: "Select version bump type:",
            choices,
          },
        ]);

        if (bumpType === "custom") {
          const { customVersion } = await inquirer.prompt([
            {
              type: "input",
              name: "customVersion",
              message: "Enter version (X.Y.Z):",
              validate: (v: string) =>
                isValidStableVersion(v) || "Invalid format. Use X.Y.Z (e.g., 2.0.0)",
            },
          ]);
          newVersion = toBareVersion(customVersion);
        } else {
          newVersion = bumpVersion(currentVersion, bumpType);
        }
      }

      // Every spelling that reaches a higher major (--type major, --version, the prompt's major or
      // custom version) is refused on a mirror here, before the confirmation and any clone.
      requireNotMirrorMajor({
        datasetId,
        source: dataset.source,
        current: currentVersion,
        next: newVersion,
      });

      console.log();
      console.log(
        `  ${chalk.bold("Version bump:")} ${currentVersion} -> ${chalk.green(newVersion)}`,
      );

      // The pull request is titled "Release v<version>", and the review reads that title: a version
      // that starts with a year makes an author-year key of it.
      requireSentTitle(buildReleaseTitle(newVersion));

      // Confirm
      const result = await confirm(`Create release PR for ${datasetId} v${newVersion}?`, {
        yes: options.yes,
      });
      if (result !== "confirmed") {
        console.log("Cancelled.");
        return;
      }

      // Determine working directory
      let workDir: string;
      let needsClone = true;

      if (options.dir) {
        if (!existsSync(options.dir)) {
          console.log(chalk.red(`Error: Directory not found: ${options.dir}`));
          process.exit(1);
        }
        workDir = resolve(options.dir);
        needsClone = false;
      } else {
        workDir = mkdtempSync(join(tmpdir(), `nemar-release-${datasetId}-`));
      }

      // Clone if needed
      if (needsClone) {
        const cloneUrl = `https://github.com/${dataset.github_repo}.git`;
        const cloneSpinner = ora("Cloning dataset...").start();
        // A NEMAR working clone: it edits and pushes metadata and never transfers, so it enables
        // no special remote (one autoenabled here would be left unverified by git-annex
        // 10.20261113 and later, #2675).
        const cloneResult = await cloneDataset(cloneUrl, workDir, { autoenable: false });
        if (!cloneResult.success) {
          cloneSpinner.fail(`Clone failed: ${cloneResult.error}`);
          process.exit(1);
        }
        cloneSpinner.succeed("Cloned dataset");
      }

      // Create release branch
      const branchName = `release/v${newVersion}`;
      const branchSpinner = ora("Creating release branch...").start();

      const branchProc = spawn({
        cmd: ["git", "checkout", "-b", branchName],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await branchProc.exited) !== 0) {
        const stderr = await new Response(branchProc.stderr).text();
        branchSpinner.fail(`Failed to create branch: ${stderr.trim()}`);
        process.exit(1);
      }
      branchSpinner.succeed(`Created branch: ${branchName}`);

      // Update dataset_description.json
      const descPath = join(workDir, "dataset_description.json");
      if (!existsSync(descPath)) {
        console.log(chalk.red("Error: dataset_description.json not found in repo"));
        process.exit(1);
      }

      let descContent: Record<string, unknown>;
      try {
        descContent = JSON.parse(readFileSync(descPath, "utf-8"));
      } catch (err) {
        if (err instanceof SyntaxError) {
          console.log(chalk.red("Error: dataset_description.json contains invalid JSON"));
        } else {
          console.log(chalk.red(`Error: Could not read dataset_description.json: ${err}`));
        }
        process.exit(1);
      }
      descContent.Version = newVersion;
      writeFileSync(descPath, `${JSON.stringify(descContent, null, 2)}\n`);

      // Commit
      const commitSpinner = ora("Committing version bump...").start();
      const addProc = spawn({
        cmd: ["git", "add", "dataset_description.json"],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await addProc.exited) !== 0) {
        const stderr = await new Response(addProc.stderr).text();
        commitSpinner.fail(`Failed to stage changes: ${stderr.trim()}`);
        process.exit(1);
      }

      const commitProc = spawn({
        cmd: ["git", "commit", "-m", `Bump version to ${newVersion}`],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await commitProc.exited) !== 0) {
        const stderr = await new Response(commitProc.stderr).text();
        commitSpinner.fail(`Commit failed: ${stderr.trim()}`);
        process.exit(1);
      }
      commitSpinner.succeed("Committed version bump");

      // Push branch
      const pushSpinner = ora("Pushing branch...").start();
      const pushResult = await pushBranch(workDir, branchName);
      if (!pushResult.success) {
        pushSpinner.fail(`Push failed: ${pushResult.error}`);
        process.exit(1);
      }
      pushSpinner.succeed("Pushed branch");

      // Create PR via gh CLI
      let prCreated = false;
      const prSpinner = ora("Creating pull request...").start();
      try {
        const prTitle = buildReleaseTitle(newVersion);
        const prBody = `## Version Bump\n\nBumps ${datasetId} from ${currentVersion} to ${newVersion}.\n\nOn merge, CI will:\n- Tag the release (v${newVersion}) if the dataset has been published; before the first publication, the publication tags it\n- Publish a version DOI (if a concept DOI exists)`;

        const prProc = spawn({
          cmd: [
            "gh",
            "pr",
            "create",
            "--repo",
            dataset.github_repo,
            "--head",
            branchName,
            "--base",
            "main",
            "--title",
            prTitle,
            "--body",
            prBody,
          ],
          cwd: workDir,
          stdout: "pipe",
          stderr: "pipe",
        });

        const prUrl = (await new Response(prProc.stdout).text()).trim();
        if ((await prProc.exited) !== 0) {
          const stderr = await new Response(prProc.stderr).text();
          throw new Error(stderr.trim() || "gh pr create failed");
        }

        prCreated = true;
        prSpinner.succeed("Created pull request");
        console.log();
        console.log(`  ${chalk.cyan("PR:")} ${prUrl}`);
      } catch (prError) {
        prSpinner.fail("Failed to create PR");
        const errorMsg = prError instanceof Error ? prError.message : String(prError);
        console.log(chalk.red(`  ${errorMsg}`));
        if (errorMsg.includes("not found") || errorMsg.includes("command not found")) {
          console.log(chalk.yellow("  Install: brew install gh"));
        } else if (errorMsg.includes("auth") || errorMsg.includes("401")) {
          console.log(chalk.yellow("  Run: gh auth login"));
        }
        console.log(chalk.dim(`  Branch ${branchName} has been pushed. Create the PR manually.`));
      }

      // Monitor mode (only if PR was created successfully)
      if (options.monitor && prCreated) {
        console.log();
        console.log(chalk.dim("Monitoring CI checks..."));
        console.log(chalk.dim("  Press Ctrl+C to stop monitoring"));

        let attempts = 0;
        const maxAttempts = 60; // 10 minutes at 10s intervals

        while (attempts < maxAttempts) {
          await new Promise((r) => setTimeout(r, 10000));
          attempts++;

          const checkProc = spawn({
            cmd: ["gh", "pr", "checks", "--repo", dataset.github_repo, branchName],
            cwd: workDir,
            stdout: "pipe",
            stderr: "pipe",
          });
          const checkOutput = await new Response(checkProc.stdout).text();
          const checkExit = await checkProc.exited;

          if (checkExit === 0) {
            console.log(chalk.green("  All checks passed!"));

            const mergeResult = await confirm("Merge the PR?", { yes: options.yes });
            if (mergeResult === "confirmed") {
              const mergeProc = spawn({
                cmd: [
                  "gh",
                  "pr",
                  "merge",
                  "--repo",
                  dataset.github_repo,
                  branchName,
                  "--squash",
                  "--delete-branch",
                ],
                cwd: workDir,
                stdout: "pipe",
                stderr: "pipe",
              });
              const mergeExit = await mergeProc.exited;
              if (mergeExit === 0) {
                console.log(chalk.green("  PR merged successfully!"));
              } else {
                const mergeErr = await new Response(mergeProc.stderr).text();
                console.log(chalk.red(`  Merge failed: ${mergeErr.trim()}`));
              }
            }
            break;
          }

          // Check if any failed
          if (checkOutput.includes("fail") || checkOutput.includes("X")) {
            console.log(chalk.red("  Some checks failed:"));
            console.log(checkOutput);
            break;
          }

          process.stdout.write(chalk.dim("."));
        }

        if (attempts >= maxAttempts) {
          console.log(chalk.yellow("\n  Timed out waiting for checks."));
        }
      }

      if (needsClone) {
        console.log();
        console.log(chalk.dim(`Working directory: ${workDir}`));
        console.log(chalk.dim("You can delete this directory after the PR is merged."));
      }
    },
  );

// ---------------------------------------------------------------------------
// Pull request text: the author's own words, refused when nobody could read them
// ---------------------------------------------------------------------------

/** How a command spells the two pieces of pull request text, for what it tells the author. */
interface PrTextFlags {
  /** The command, as the first sentence of a refusal names it. */
  command: string;
  /** The title option as the author types it, e.g. "--message". */
  title: string;
  /** The description option as the author types it. */
  description: string;
  /** A complete command that would have worked. */
  example: string;
}

interface PrTextGiven {
  title?: string;
  description?: string;
}

/** What decides whether a missing piece of text can be asked for: `--yes`, and a terminal. */
interface AskMode {
  yes: boolean;
  terminal: boolean;
}

const UPDATE_TEXT_FLAGS: PrTextFlags = {
  command: "nemar dataset update",
  title: "--message",
  description: "--description",
  example:
    'nemar dataset update -m "Add twelve subjects" --description "Adds sub-21 to sub-32, each with a resting-state recording."',
};

const PUSH_TEXT_FLAGS: PrTextFlags = {
  command: "nemar dataset push --pr",
  title: "--title",
  description: "--body",
  example:
    'nemar dataset push --pr -t "Add the second session" -b "Adds ses-02 for sub-01 to sub-05."',
};

const PR_TEXT_QUESTIONS: Record<TextKind, string> = {
  title: "Title (one line saying what changed):",
  description: "Description (what changed and why):",
};

const PR_TEXT_SUBJECT: Record<TextKind, string> = {
  title: "The title",
  description: "The description",
};

/**
 * Settle the pull request text the author put on the command line, before the command touches the
 * network or the repository. Text a person could not read is refused. Missing text is refused too,
 * unless a terminal is attached and there is no `--yes`, where {@link askForPrText} asks for it
 * once there is a change to describe. `--yes` stands in for a confirmation, never for the words.
 *
 * An empty value is text the author gave and got wrong, not text they left out: `-m ""` from an
 * unset shell variable must not fall through to a prompt, or to nothing.
 */
function requirePrText(given: PrTextGiven, flags: PrTextFlags, mode: AskMode): PrTextGiven {
  const interactive = mode.terminal && !mode.yes;
  const settled: PrTextGiven = {};
  const refusals: string[] = [];
  const missing: string[] = [];
  for (const [kind, raw, flag] of [
    ["title", given.title, flags.title],
    ["description", given.description, flags.description],
  ] as const) {
    if (raw === undefined) {
      missing.push(flag);
      continue;
    }
    const problem = findTextProblem(kind, raw);
    if (problem) {
      refusals.push(describeTextProblem(`${PR_TEXT_SUBJECT[kind]} (${flag})`, problem));
    } else {
      settled[kind] = cleanPrText(kind, raw);
    }
  }
  if (refusals.length === 0 && (missing.length === 0 || interactive)) return settled;

  for (const refusal of refusals) console.log(chalk.red(`Error: ${refusal}`));
  if (missing.length > 0 && !interactive) {
    console.log(
      chalk.red(
        `Error: ${flags.command} needs a pull request title and description; missing ${missing.join(" and ")}.`,
      ),
    );
    console.log(
      "  They are written into the pull request for a person to read, so say in plain words what changed.",
    );
    // Say the reason that is true: --yes at a terminal is the one case where asking is possible.
    console.log(
      mode.yes
        ? mode.terminal
          ? "  --yes does not stand in for them: drop it to be asked for them here, or pass both."
          : "  --yes does not stand in for them, and without a terminal nothing can ask for them: pass both."
        : "  Without a terminal nothing can ask for them: pass both.",
    );
    console.log(chalk.dim(`  Example: ${flags.example}`));
  }
  // A refusal of what was typed, not a failure worth a bug report (see the exit hook in index.ts).
  markUsageExit();
  process.exit(1);
}

/**
 * Refuse a title the review would refuse as it will be SENT, before anything is changed or pushed.
 * `update` adds the version to the author's title and `release` writes the title itself, so a title
 * that passed {@link requirePrText} can still be refused: a calendar version such as 2020.1.0 makes
 * `(v2020.1.1)`, which the naming rule reads as an author and a year. The message names the title
 * exactly as it would be sent.
 */
function requireSentTitle(sent: string): void {
  const problem = findSentTitleProblem(sent);
  if (problem === null) return;
  console.log(chalk.red(`Error: ${describeSentTitleProblem(sent, problem)}`));
  console.log(chalk.dim("  Nothing was changed."));
  // A refusal of the title, which is not a failure worth a bug report (see the exit hook in index.ts).
  markUsageExit();
  process.exit(1);
}

/**
 * Refuse a major version of a mirror before anything is cloned, changed or pushed: on an OpenNeuro
 * mirror a major means an upstream re-pull, which only `nemar admin repull` makes (ADR 0006, ADR
 * 0111 decision 5). The CLI's own rule; the dataset repositories' workflows do not read it.
 */
function requireNotMirrorMajor(args: {
  datasetId: string;
  source: string | null | undefined;
  current: string;
  next: string;
}): void {
  const refusal = refuseMirrorMajor(args);
  if (refusal === null) return;
  console.log(chalk.red(`Error: ${refusal}`));
  console.log(
    chalk.dim("  Nothing was changed. NEMAR's own changes to a mirror take minor and patch."),
  );
  // A refusal of what was asked for, not a failure worth a bug report (see the exit hook in index.ts).
  markUsageExit();
  process.exit(1);
}

/**
 * The version `update` will release, read from the clone's own `dataset_description.json`, or null
 * when it cannot be told from here: no file, no `Version`, a version or a bump it cannot read. The
 * steps after sign-in report each of those in their own words; this only answers when it can, so
 * the title as sent can be checked before sign-in.
 */
function plannedUpdateVersion(workDir: string, bump: string): string | null {
  if (!["patch", "minor", "major"].includes(bump)) return null;
  try {
    const desc = JSON.parse(readFileSync(join(workDir, "dataset_description.json"), "utf-8"));
    if (typeof desc.Version !== "string" || !desc.Version) return null;
    return bumpVersion(desc.Version, bump as "patch" | "minor" | "major");
  } catch {
    return null;
  }
}

/**
 * Ask until the text is one a person can read. A refusal asks again on a fresh line rather than
 * validating in place: inquirer writes the refused text back onto the line to be edited, and under
 * `TERM=dumb` (an Emacs shell, some wrappers) no editing key works, so the person could never
 * remove it. Measured with inquirer 9 under Bun: backspace and Ctrl-U edit under `xterm`, and do
 * nothing under `dumb`.
 */
async function promptForPrText(kind: TextKind): Promise<string> {
  for (;;) {
    const { value } = await inquirer.prompt<{ value: string }>([
      { type: "input", name: "value", message: PR_TEXT_QUESTIONS[kind] },
    ]);
    const problem = findTextProblem(kind, value);
    if (!problem) return cleanPrText(kind, value);
    console.log(chalk.red(`  ${describeTextProblem("That", problem)}`));
  }
}

/** At a terminal, ask for the pieces of pull request text the command line did not carry. */
async function askForPrText(given: PrTextGiven): Promise<Required<PrTextGiven>> {
  const title = given.title ?? (await promptForPrText("title"));
  const description = given.description ?? (await promptForPrText("description"));
  return { title, description };
}

/** The title and body for `push --pr`: given, asked for at a terminal, or refused. */
async function settlePushPrText(options: {
  title?: string;
  body?: string;
}): Promise<Required<PrTextGiven>> {
  const given = requirePrText(
    { title: options.title, description: options.body },
    PUSH_TEXT_FLAGS,
    { yes: false, terminal: process.stdin.isTTY === true },
  );
  return askForPrText(given);
}

/**
 * The branches `push --pr` never opens a pull request from: the dataset's own main line. One test
 * for the two places that must agree, the one that settles the text before the push and the one
 * that skips the pull request after it; if they differed, a prompt could appear after the push.
 */
const isTrunkBranch = (name: string): boolean => name === "main" || name === "master";

/** Whether the server refused because the storage of unpublished data is not private. It says what to do. */
const isPrepublishNotPrivate = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.rawBody as { code?: unknown } | null | undefined)?.code === "prepublish_not_private";

/** The codes of a refusal that is about the dataset's own storage, whatever its HTTP status. */
const UPLOAD_REFUSED_CODES: readonly unknown[] = [
  "dataset_storage_not_private",
  "dataset_being_published",
];

/**
 * Whether the server refused an upload because the dataset's own storage is not shown to be private, or is
 * being made public. It says what to do. A 5xx with such a code is an answer, not the lack of one.
 */
const isUploadRefused = (error: unknown): boolean =>
  error instanceof ApiError &&
  UPLOAD_REFUSED_CODES.includes((error.rawBody as { code?: unknown } | null | undefined)?.code);

/**
 * The data copy of `nemar dataset push` and `nemar dataset update` when NEMAR issued upload
 * credentials: the renewing, location-log-driven copy, renewed through the same credentials
 * request, with the size check against a listing of the place the backend names and the check
 * that `remoteName` stores to that place. Prints its own progress and outcome lines; the caller
 * decides what a failure stops.
 */
async function copyDataWithLease(args: {
  cwd: string;
  remoteName: string;
  jobs: number;
  creds: Awaited<ReturnType<typeof requestUploadCredentials>>;
  datasetId: string;
}): Promise<Awaited<ReturnType<typeof copyAnnexedForPush>>> {
  const { cwd, remoteName, creds, datasetId } = args;
  let spinner = ora(`Copying data to S3 (${remoteName})...`).start();
  const copied = await copyAnnexedForPush({
    absolutePath: cwd,
    remote: remoteName,
    jobs: args.jobs,
    lease: leaseFromResponse(toS3Credentials(creds.credentials), creds.credentials.expiration),
    renewLease: async () => {
      return renewedLeaseFor(creds.s3, await requestUploadCredentials(datasetId));
    },
    onCredentialsRenewed: (count, reason) => {
      spinner.info(`Renewed upload credentials (${reason}; renewal ${count})`);
      spinner = ora(`Copying data to S3 (${remoteName})...`).start();
    },
    onRenewRetry: (attempt, delayMs, error) => {
      spinner.info(renewRetryLine(attempt, delayMs, error));
      spinner = ora(`Copying data to S3 (${remoteName})...`).start();
    },
    onPlan: (plan) => {
      spinner.text = `Copying ${plan.pending} pending of ${plan.total} annexed file(s) to S3 (${remoteName}) in ${plan.copyBatchCount} batch(es)${plan.recorded > 0 ? `; the listing confirmed ${plan.recorded} already recorded there` : ""}...`;
    },
    onListing: (files, page) => {
      spinner.text = `Listing the S3 remote to check the sizes of ${files} annexed file(s)${page > 0 ? ` (page ${page} read)` : ""}...`;
    },
    // The size check lists where the backend says this dataset's objects are, with the lease the
    // copy holds: never the environment's AWS keys.
    inventory: s3Inventory({
      bucket: creds.s3.bucket,
      region: creds.s3.region,
      prefix: creds.s3.prefix,
    }),
    // The remote the copy selected must store to the place that is listed, or its location log
    // would be reconciled with a listing of somewhere else.
    checkPlace: () => listedPlaceProblem(cwd, remoteName, creds.s3),
    datasetId,
  });
  if (!copied.success) {
    spinner.fail("S3 push failed");
    console.log(chalk.red(`  ${copied.error}`));
    if (copied.hint) console.log(chalk.yellow(`  ${copied.hint}`));
  } else {
    const reconciled = formatReconcile(copied.reconciled);
    spinner.succeed(
      `Copied ${copied.filesCopied} file(s) to S3; all ${copied.total} annexed file(s) recorded at ${remoteName}${reconciled ? `; ${reconciled}` : ""}; ${copied.sizeChecked} size-checked against a listing of the remote${copied.unsized > 0 ? `, ${copied.unsized} could not be (${UNSIZED_REASON})` : ""}${copied.renewals > 0 ? ` (${copied.renewals} credential renewal(s))` : ""}`,
    );
  }
  return copied;
}

/**
 * Why a copy that stopped must not be followed by a push of git alone, when the size check is what
 * stopped it, naming `rerun` as the command that tries again; `null` for any other failure. After
 * a failed size check the git-annex branch records copies the check found untrue. A check that
 * could not verify says the same only when the run changed the location log (`logChanged`); when it
 * changed nothing (the listing was refused before any copy), it says that instead.
 */
function sizeCheckStopLine(
  kind: "size_check_failed" | "unverifiable" | null,
  rerun: string,
  logChanged = true,
): string | null {
  if (kind === "size_check_failed") {
    return "  Nothing was pushed to GitHub, and git must not be pushed on its own: the git-annex branch records these objects as present at the remote, which is what the size check just found untrue. What can be done about each file is in the lines above.";
  }
  if (kind === "unverifiable" && !logChanged) {
    return `  Nothing was pushed to GitHub, and this run sent nothing and changed nothing in the location log. Once the cause above is fixed, re-run ${rerun}.`;
  }
  if (kind === "unverifiable") {
    return `  Nothing was pushed to GitHub, and git must not be pushed on its own: the git-annex branch records copies whose sizes at the remote were not checked. Re-run ${rerun}; it copies only what the remote lacks and takes the listing again.`;
  }
  return null;
}

// Update command - push data/metadata changes via PR
datasetCommand
  .command("update")
  .description("Push local changes to a dataset via PR")
  .argument("[path]", "Path to local dataset clone (default: current directory)")
  .option("--bump <type>", "Version bump type: patch, minor, or major", "patch")
  .option("--branch <name>", "Custom branch name")
  .option(
    "-m, --message <title>",
    "Title of the update: the pull request title and the CHANGES entry (required)",
  )
  .option(
    "--description <text>",
    "What changed and why, in plain words: the pull request body (required)",
  )
  .option("--monitor", "Watch CI checks and offer to merge")
  .option(YES_OPTION, YES_DESCRIPTION)
  .addHelpText(
    "after",
    `
Description:
  Push local changes (metadata or data files) to a dataset via a pull
  request. Automatically bumps the version, writes the CHANGES entry for
  it, commits, pushes, and creates a PR. For data files (annexed), copies
  them to S3 via git-annex.

  Run this from inside a dataset clone, or pass the path as an argument.

Title and description (both required):
  A reviewer reads the title (-m) and the description (--description),
  and so does NEMAR's automated review, so say in plain words what changed
  and why. The title is also the new version's entry in CHANGES (created if
  the dataset has none), and reads there as you wrote it.
  An empty value, placeholder text such as "Save changes", text with no
  words in it, a pasted hash or JSON, and a title with a citation in it,
  an author and a year such as Lee2019 or a DOI, anywhere in it, or an
  unfilled template field, are refused (cite the paper in
  ReferencesAndLinks and the README instead). The description may cite the
  paper as the paper is cited. The title is refused as it will be sent,
  with the version after it, so a version that starts with a year, such
  as 2020.1.0, is refused too. At a terminal the command asks for what you
  leave out; with --yes, or without a terminal, it refuses instead.

Note:
  This is the recommended way to update public datasets. It creates a
  PR that must be reviewed before merging. For private datasets, you
  can also use 'nemar dataset push' for direct updates.

Examples:
  $ cd nm000104 && nemar dataset update -m "Add twelve subjects" \\
      --description "Adds sub-21 to sub-32, each with a resting-state recording."
  $ nemar dataset update ./nm000104 --bump minor -m "Add new subjects" \\
      --description "Second cohort, recorded in 2026."
  $ nemar dataset update --branch fix/metadata -m "Fix participant ages" \\
      --description "Ages in participants.tsv were in months; they are now in years."`,
  )
  .action(
    async (
      path: string | undefined,
      options: {
        bump: string;
        branch?: string;
        message?: string;
        description?: string;
        monitor?: boolean;
        yes?: boolean;
      },
    ) => {
      // The pull request text comes first: a missing or unreadable title or description is a
      // usage error, refused before auth, the network or the repository is touched. A terminal is
      // asked for what it left out only once there is a change to describe (askForPrText below).
      const givenText = requirePrText(
        { title: options.message, description: options.description },
        UPDATE_TEXT_FLAGS,
        { yes: options.yes === true, terminal: process.stdin.isTTY === true },
      );

      // The title the review will see is the author's title and the version, so it is asked about
      // as sent, here, before sign-in, whenever the clone says which version that will be. A title
      // typed at a prompt, or a version that cannot be read yet, is asked about again below.
      const plannedVersion = plannedUpdateVersion(resolve(path || "."), options.bump);
      if (givenText.title !== undefined && plannedVersion !== null) {
        requireSentTitle(buildUpdateTitle(givenText.title, plannedVersion));
      }

      requireAuth();

      await checkPrerequisitesForCommand("update");

      const workDir = resolve(path || ".");

      if (!existsSync(join(workDir, ".git"))) {
        console.log(chalk.red("Error: Not a git repository"));
        console.log("  Run this from inside a dataset clone, or pass the path.");
        process.exit(1);
      }

      // Detect dataset ID from remote
      const datasetId = await getDatasetIdFromRemote(workDir);
      if (!datasetId) {
        console.log(chalk.red("Error: Could not detect dataset ID from git remote"));
        process.exit(1);
      }

      console.log(`  Dataset: ${chalk.cyan(datasetId)}`);

      // Check we're on main branch
      const currentBranchName = await getCurrentBranch(workDir);
      if (currentBranchName !== "main") {
        console.log(
          chalk.yellow(`Warning: Currently on branch '${currentBranchName}', expected 'main'`),
        );
        const result = await confirm("Continue anyway?", { yes: options.yes });
        if (result !== "confirmed") {
          console.log("Cancelled.");
          return;
        }
      }

      // Check for changes. `-z` keeps every path whole: the plain output was trimmed as a block,
      // which took the leading space of a work tree change (" M path") off the first line only
      // and left its path one letter short.
      const statusProc = spawn({
        cmd: ["git", "status", "--porcelain", "-z"],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const changedPaths = parsePorcelainPaths(await new Response(statusProc.stdout).text());
      if ((await statusProc.exited) !== 0) {
        console.log(chalk.red("Error: Failed to check git status"));
        process.exit(1);
      }

      if (changedPaths.length === 0) {
        console.log(chalk.yellow("No changes detected."));
        console.log("  Make changes to the dataset files, then run this command again.");
        return;
      }

      // Categorize changes
      const dataFiles: string[] = [];
      const metadataFiles: string[] = [];
      for (const filePath of changedPaths) {
        // Common neuroimaging data file extensions (typically git-annex managed)
        if (/\.(edf|bdf|set|fdt|nwb|eeg|vhdr|vmrk|cnt|mff|gz)$/i.test(filePath)) {
          dataFiles.push(filePath);
        } else {
          metadataFiles.push(filePath);
        }
      }

      console.log();
      if (metadataFiles.length > 0) {
        console.log(`  ${chalk.bold("Metadata files:")} ${metadataFiles.length}`);
        for (const f of metadataFiles.slice(0, 5)) {
          console.log(`    ${f}`);
        }
        if (metadataFiles.length > 5) {
          console.log(chalk.dim(`    ... and ${metadataFiles.length - 5} more`));
        }
      }
      if (dataFiles.length > 0) {
        console.log(`  ${chalk.bold("Data files:")} ${dataFiles.length}`);
        for (const f of dataFiles.slice(0, 5)) {
          console.log(`    ${f}`);
        }
        if (dataFiles.length > 5) {
          console.log(chalk.dim(`    ... and ${dataFiles.length - 5} more`));
        }
      }

      // Get dataset info for github_repo
      const infoSpinner = ora("Fetching dataset info...").start();
      let dataset: Dataset;
      try {
        dataset = await getDataset(datasetId);
        infoSpinner.succeed();
      } catch (error) {
        if (error instanceof ApiError) {
          infoSpinner.fail(error.message);
        } else {
          infoSpinner.fail("Failed to fetch dataset");
        }
        process.exit(1);
      }

      if (!dataset.github_repo) {
        console.log(chalk.red("Error: Dataset has no GitHub repository"));
        process.exit(1);
      }

      // Get current version (required for correct version bumping)
      let currentVersion: string;
      const versionDescPath = join(workDir, "dataset_description.json");
      if (!existsSync(versionDescPath)) {
        console.log(chalk.red("Error: dataset_description.json not found"));
        console.log("  This file is required for BIDS datasets.");
        process.exit(1);
      }
      try {
        const desc = JSON.parse(readFileSync(versionDescPath, "utf-8"));
        if (typeof desc.Version !== "string" || !desc.Version) {
          console.log(chalk.red("Error: No Version field in dataset_description.json"));
          console.log('  Set the Version field before updating (e.g., "Version": "1.0.0").');
          process.exit(1);
        }
        currentVersion = desc.Version;
      } catch (err) {
        if (err instanceof SyntaxError) {
          console.log(chalk.red("Error: dataset_description.json contains invalid JSON"));
        } else {
          console.log(chalk.red(`Error: Could not read dataset_description.json: ${err}`));
        }
        process.exit(1);
      }

      const bumpType = options.bump as "patch" | "minor" | "major";
      if (!["patch", "minor", "major"].includes(bumpType)) {
        console.log(chalk.red(`Error: Invalid bump type: ${options.bump}`));
        process.exit(1);
      }
      const newVersion = bumpVersion(currentVersion, bumpType);
      // `--bump major` reaches a mirror's next major: refused before the branch or any change.
      requireNotMirrorMajor({
        datasetId,
        source: dataset.source,
        current: currentVersion,
        next: newVersion,
      });

      console.log(
        `  ${chalk.bold("Version bump:")} ${currentVersion} -> ${chalk.green(newVersion)}`,
      );

      // A change log the entry cannot safely go into is found now, before the prompts and before
      // anything is changed. Once the branch exists and the version is bumped, a refusal would
      // leave the work tree half changed, and a second run would bump the version again.
      try {
        inspectChangelog(workDir, newVersion);
      } catch (error) {
        console.log(chalk.red(`Error: Cannot update the change log: ${errorDetail(error)}`));
        console.log(chalk.dim("  Nothing was changed."));
        // The state of the dataset, not a bug in the CLI: no invitation to file one.
        markReportedExit();
        process.exit(1);
      }

      // At a terminal, ask for whatever the command line left out; every other path already
      // holds both (requirePrText refused the run above otherwise).
      const { title, description } = await askForPrText(givenText);
      requireSentTitle(buildUpdateTitle(title, newVersion));

      // Confirm
      const confirmResult = await confirm(`Create update PR for ${datasetId}?`, {
        yes: options.yes,
      });
      if (confirmResult !== "confirmed") {
        console.log("Cancelled.");
        return;
      }

      // Everything that can stop the update before it commits is asked here, before the branch,
      // the version bump and the commit: the upload credentials, the data remote and NEMAR's
      // vouching for it. A stop here makes no commit and sends or pushes nothing (setting up the
      // remote may have recorded it locally), so running `nemar dataset update` again is the way
      // to try again.
      // Annotated, so a call narrows like a `throw` does.
      const stopBeforeChange: (reason: string) => never = (reason) => {
        console.log(chalk.yellow(reason));
        console.log(
          chalk.yellow(
            "  No commit was made, and nothing was sent to S3 or pushed to GitHub. Once the cause above is fixed, run 'nemar dataset update' again with the same title and description.",
          ),
        );
        process.exit(1);
      };

      // What the copy and the push vouch for when git-annex 10.20261113 or later has left a special
      // remote unverified (#2675): nemar-s3 as the backend's S3 configuration names it, once
      // upload credentials came with one, over the remotes NEMAR expects of any clone.
      let updateExpected: ExpectedRemotes = {};
      // Set when NEMAR issued upload credentials: the data files then go to `dataRemote` with them.
      let updateCreds: Awaited<ReturnType<typeof requestUploadCredentials>> | null = null;
      let dataRemote: string | null = null;

      if (dataFiles.length > 0) {
        const annexCheck = spawn({
          cmd: ["git", "annex", "version"],
          cwd: workDir,
          stdout: "pipe",
          stderr: "pipe",
        });
        if ((await annexCheck.exited) === 0) {
          // Get STS credentials for S3 upload
          let s3Spinner = ora("Requesting upload credentials...").start();
          try {
            updateCreds = await requestUploadCredentials(datasetId);
            s3Spinner.succeed(
              credentialsReceivedLine("Upload", updateCreds.credentials.expiration),
            );
          } catch (credError) {
            s3Spinner.fail(`Could not get upload credentials: ${errorDetail(credError)}`);
            // A refusal (403) is the backend's answer to a contributor without write access, who
            // opens the pull request without sending data. Anything else (a 5xx, no answer) is a
            // failure to get an answer, and the update stops before it commits.
            if (credError instanceof ApiError && credError.statusCode === 403) {
              console.log(
                chalk.yellow(
                  "  Data files will not be uploaded; the pull request is opened without them.",
                ),
              );
            } else {
              stopBeforeChange("  The upload credentials could not be obtained.");
            }
          }

          if (updateCreds) {
            updateExpected = expectedFromS3Config(
              updateCreds.s3,
              awsCredentialEnv(toS3Credentials(updateCreds.credentials)),
            );
            // A clone of a dataset that predates the S3 remote has none: nemar-s3 is set up here.
            if ((await getAnnexS3Remotes(workDir)).length === 0) {
              const testEndpoint = loopbackTestEndpoint();
              s3Spinner = ora("Configuring S3 remote...").start();
              const s3Config = await configureS3Remote(
                workDir,
                {
                  name: "nemar-s3",
                  bucket: updateCreds.s3.bucket,
                  prefix: updateCreds.s3.prefix,
                  region: updateCreds.s3.region,
                  publicUrl: `https://${updateCreds.s3.bucket}.s3.${updateCreds.s3.region}.amazonaws.com`,
                  // A local S3 stand-in, only when a test names one on this machine; unset in
                  // every real run, where the remote is Amazon's for the bucket and region.
                  ...(testEndpoint ? { testEndpoint } : {}),
                },
                toS3Credentials(updateCreds.credentials),
              );
              // git-annex caches the credentials it was configured with; the copy takes them from
              // its lease, so none are left behind whatever happens next.
              await clearAnnexCredentials(workDir);
              if (!s3Config.success) {
                s3Spinner.fail(`Failed to configure S3 remote: ${s3Config.error}`);
                stopBeforeChange(
                  "  nemar-s3 could not be set up, so the data files have no remote.",
                );
              }
              s3Spinner.succeed("S3 remote configured");
            }
            // The remote `nemar dataset push` would choose; the copy's place check then refuses it
            // unless it stores where the backend says this dataset's objects are. It is null only
            // when no S3 remote is usable, which a successful set-up above rules out (enabling
            // nemar-s3 also clears an annex-ignore on it): a guard, not a path a clone takes.
            const s3Remotes = await getAnnexS3Remotes(workDir);
            dataRemote = await selectAnnexS3Remote(workDir, s3Remotes);
            if (!dataRemote) {
              console.log(
                chalk.red(
                  "Error: This clone has no usable S3 remote to send the data files to; a remote marked annex-ignore is never used.",
                ),
              );
              stopBeforeChange("  The data files have no remote to go to.");
            }
            // Where the backend lists this dataset's objects, asked on every git-annex version and for a
            // remote git-annex already verified, so a refusal comes before the commit. First, because
            // a dataset that moved has its new place on origin's git-annex branch, which this takes.
            const misplaced = await placeProblemAfterFetch(workDir, dataRemote, updateCreds.s3);
            if (misplaced) {
              console.log(chalk.red(`Error: ${misplaced}`));
              stopBeforeChange(
                "  The data remote does not store where NEMAR lists this dataset's objects.",
              );
            }
            // A remote NEMAR will not vouch for would refuse the copy and the push alike.
            const vouched = await verifyExpectedRemotes(workDir, updateExpected);
            if (!vouched.ok) {
              console.log(chalk.red(`Error: ${vouched.error}`));
              stopBeforeChange("  NEMAR did not vouch for the data remote.");
            }
          }
        } else {
          console.log(
            chalk.yellow("  git-annex not available; data files will be committed to git."),
          );
        }
      }

      // Create branch
      const timestamp = Date.now().toString(36);
      const branchName = options.branch || `update/${datasetId}-${timestamp}`;

      const branchSpinner = ora("Creating update branch...").start();
      const branchProc = spawn({
        cmd: ["git", "checkout", "-b", branchName],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await branchProc.exited) !== 0) {
        const stderr = await new Response(branchProc.stderr).text();
        branchSpinner.fail(`Failed to create branch: ${stderr.trim()}`);
        process.exit(1);
      }
      branchSpinner.succeed(`Created branch: ${branchName}`);

      // Bump version in dataset_description.json (already validated above)
      const descPath = join(workDir, "dataset_description.json");
      let descContent: Record<string, unknown>;
      try {
        descContent = JSON.parse(readFileSync(descPath, "utf-8"));
      } catch (err) {
        if (err instanceof SyntaxError) {
          console.log(chalk.red("Error: dataset_description.json contains invalid JSON"));
        } else {
          console.log(chalk.red(`Error: Could not read dataset_description.json: ${err}`));
        }
        process.exit(1);
      }
      descContent.Version = newVersion;
      writeFileSync(descPath, `${JSON.stringify(descContent, null, 2)}\n`);

      // The change log gets the entry the review looks for: a heading for the new version, with
      // the author's own title under it. Before the commit, so it is part of it. Everything that
      // can be refused was refused by inspectChangelog above; an error from the write itself is an
      // unexpected I/O failure and is reported as one by the top-level handler.
      const entry = writeChangelogEntry(workDir, newVersion, title, localIsoDate(new Date()));
      console.log(chalk.dim(`  ${describeChangelogWrite(entry, newVersion)}`));

      // Stage all changes and commit
      const commitSpinner = ora("Committing changes...").start();
      const addProc = spawn({
        cmd: ["git", "add", "-A"],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await addProc.exited) !== 0) {
        const stderr = await new Response(addProc.stderr).text();
        commitSpinner.fail(`Failed to stage changes: ${stderr.trim()}`);
        process.exit(1);
      }

      // What the commit will contain, as git will record it: the pull request body lists it.
      const stagedProc = spawn({
        cmd: ["git", "diff", "--cached", "--name-status", "-z", "--no-renames"],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const changedFiles: ChangedFile[] = parseStagedChanges(
        await new Response(stagedProc.stdout).text(),
      );
      if ((await stagedProc.exited) !== 0) {
        const stderr = await new Response(stagedProc.stderr).text();
        commitSpinner.fail(`Failed to read the staged changes: ${stderr.trim()}`);
        process.exit(1);
      }

      const commitProc = spawn({
        cmd: ["git", "commit", "-m", title],
        cwd: workDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await commitProc.exited) !== 0) {
        const stderr = await new Response(commitProc.stderr).text();
        commitSpinner.fail(`Commit failed: ${stderr.trim()}`);
        process.exit(1);
      }
      commitSpinner.succeed("Committed changes");

      // The pull request text is settled before anything leaves this clone, so a run that stops
      // before the pull request can keep it for the command that finishes.
      const prTitle = buildUpdateTitle(title, newVersion);
      const prBody = buildUpdateBody({
        description,
        datasetId,
        fromVersion: currentVersion,
        toVersion: newVersion,
        files: changedFiles,
      });

      // Every stop after the commit: the update stays committed on `branchName`, where running
      // `nemar dataset update` again finds no changes. `nemar dataset push --pr` on that branch
      // finishes it (with `--no-s3` when this run was not to send data). The title and body are
      // written to files in the repository's git directory and read back by the printed command,
      // so the exact text survives the shell: the body holds backticks and several lines.
      const stopBeforePullRequest = (reason: string): never => {
        console.log(chalk.yellow(reason));
        const finish = ["nemar dataset push --pr", ...(updateCreds ? [] : ["--no-s3"])];
        let saved = false;
        try {
          const gitDir = new TextDecoder()
            .decode(
              Bun.spawnSync(["git", "rev-parse", "--absolute-git-dir"], { cwd: workDir }).stdout,
            )
            .trim();
          if (!gitDir) throw new Error("no git directory");
          const titlePath = join(gitDir, "nemar-update-pr-title");
          const bodyPath = join(gitDir, "nemar-update-pr-body");
          writeFileSync(titlePath, prTitle);
          writeFileSync(bodyPath, prBody);
          finish.push(
            `-t "$(cat ${shellQuote(titlePath)})"`,
            `-b "$(cat ${shellQuote(bodyPath)})"`,
          );
          saved = true;
        } catch {
          finish.push("-t <title> -b <body>");
        }
        console.log(
          chalk.yellow(
            `  The update is committed on branch ${branchName}, and no pull request was opened. Running 'nemar dataset update' again finds no changes there. Once the cause above is fixed, finish from ${workDir}, on that branch, with the command below: it copies only what the remote lacks, pushes the branch and the git-annex branch, then opens the pull request.`,
          ),
        );
        console.log(`    ${finish.join(" ")}`);
        if (!saved) {
          for (const line of describeUnopenedPullRequest(prTitle, prBody)) {
            console.log(chalk.dim(line));
          }
        }
        process.exit(1);
      };
      // Set once the data files are at the remote, recorded and size-checked: from then on the
      // git-annex branch must reach GitHub before a pull request is opened.
      let dataCopied = false;

      if (updateCreds && dataRemote) {
        // The copy `nemar dataset push` makes, with the lease, its renewal and the size check.
        const copied = await copyDataWithLease({
          cwd: workDir,
          remoteName: dataRemote,
          jobs: 4,
          creds: updateCreds,
          datasetId,
        });
        if (!copied.success) {
          stopBeforePullRequest(
            sizeCheckStopLine(copied.kind ?? null, "the command below", copied.logChanged) ??
              "  Nothing was pushed to GitHub.",
          );
        }
        dataCopied = true;
      }

      // Push branch (and git-annex branch if it exists)
      const pushSpinner = ora("Pushing branch...").start();
      const pushResult = await pushBranch(workDir, branchName, "origin", {
        expectedRemotes: updateExpected,
      });
      if (!pushResult.success) {
        pushSpinner.fail(`Push failed: ${pushResult.error}`);
        stopBeforePullRequest("  The branch was not pushed to GitHub.");
      }

      // Also push git-annex branch if data files were uploaded
      if (dataFiles.length > 0) {
        const annexPush = await pushAnnexBranchToGitHub(workDir, "origin");
        if (!annexPush.success) {
          // The branch moved but the git-annex branch did not: the S3 copies are not recorded on
          // GitHub, so a clone of the branch cannot get this data, and no pull request is opened.
          if (dataCopied) {
            pushSpinner.fail("Branch pushed, but the git-annex branch was not");
            console.log(chalk.yellow(`  ${annexPush.error}`));
            stopBeforePullRequest(
              "  The S3 copies are not recorded on GitHub yet, so clones cannot get this data. Nothing needs to be copied again. Do not push the git-annex branch by hand.",
            );
          }
          console.log(
            chalk.yellow(`  Warning: Failed to push git-annex branch: ${annexPush.error}`),
          );
        }
      }
      pushSpinner.succeed("Pushed branch");

      // Create PR via gh CLI
      let prCreated = false;
      const prSpinner = ora("Creating pull request...").start();
      try {
        const prProc = spawn({
          cmd: [
            "gh",
            "pr",
            "create",
            "--repo",
            dataset.github_repo,
            "--head",
            branchName,
            "--base",
            "main",
            "--title",
            prTitle,
            "--body",
            prBody,
          ],
          cwd: workDir,
          stdout: "pipe",
          stderr: "pipe",
        });

        const prUrl = (await new Response(prProc.stdout).text()).trim();
        if ((await prProc.exited) !== 0) {
          const stderr = await new Response(prProc.stderr).text();
          throw new Error(stderr.trim() || "gh pr create failed");
        }

        prCreated = true;
        prSpinner.succeed("Created pull request");
        console.log();
        console.log(`  ${chalk.cyan("PR:")} ${prUrl}`);
      } catch (prError) {
        prSpinner.fail("Failed to create PR");
        const errorMsg = prError instanceof Error ? prError.message : String(prError);
        console.log(chalk.red(`  ${errorMsg}`));
        console.log(chalk.dim(`  Branch ${branchName} has been pushed. Create the PR manually.`));
        for (const line of describeUnopenedPullRequest(prTitle, prBody)) {
          console.log(chalk.dim(line));
        }
      }

      // Monitor mode (only if PR was created successfully)
      if (options.monitor && prCreated) {
        console.log();
        console.log(chalk.dim("Monitoring CI checks..."));

        let attempts = 0;
        const maxAttempts = 60; // 10 minutes at 10s intervals

        while (attempts < maxAttempts) {
          await new Promise((r) => setTimeout(r, 10000));
          attempts++;

          const checkProc = spawn({
            cmd: ["gh", "pr", "checks", "--repo", dataset.github_repo, branchName],
            cwd: workDir,
            stdout: "pipe",
            stderr: "pipe",
          });
          const checkOutput = await new Response(checkProc.stdout).text();
          const checkExit = await checkProc.exited;

          if (checkExit === 0) {
            console.log(chalk.green("  All checks passed!"));
            const mergeResult = await confirm("Merge the PR?", { yes: options.yes });
            if (mergeResult === "confirmed") {
              const mergeProc = spawn({
                cmd: [
                  "gh",
                  "pr",
                  "merge",
                  "--repo",
                  dataset.github_repo,
                  branchName,
                  "--squash",
                  "--delete-branch",
                ],
                cwd: workDir,
                stdout: "pipe",
                stderr: "pipe",
              });
              if ((await mergeProc.exited) === 0) {
                console.log(chalk.green("  PR merged successfully!"));
              } else {
                const mergeErr = await new Response(mergeProc.stderr).text();
                console.log(chalk.red(`  Merge failed: ${mergeErr.trim()}`));
              }
            }
            break;
          }

          if (checkOutput.includes("fail") || checkOutput.includes("X")) {
            console.log(chalk.red("  Some checks failed:"));
            console.log(checkOutput);
            break;
          }

          process.stdout.write(chalk.dim("."));
        }

        if (attempts >= maxAttempts) {
          console.log(chalk.yellow("\n  Timed out waiting for checks."));
        }
      }
    },
  );

// Request access command
datasetCommand
  .command("request-access")
  .description("Request collaborator access to a dataset")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .addHelpText(
    "after",
    `
Description:
  Request collaborator access to a private NEMAR dataset. The owner is
  notified and can approve or deny; once approved you can push data via
  git-annex.

  Public datasets grant no access here, because the repository is already
  open. Fork it and submit a pull request, or ask the owner for an invite
  if you need merge rights.

Requirements:
  - NEMAR account (nemar auth login)
  - Approved user status

Examples:
  $ nemar dataset request-access nm000104`,
  )
  .action(async (datasetId) => {
    requireAuth();

    const spinner = ora(`Requesting access to ${datasetId}...`).start();

    try {
      const result = await requestDatasetAccess(datasetId);
      if (result.action === "requested") {
        // Private dataset: queued for owner approval.
        spinner.succeed(result.message);
        console.log();
        console.log(
          chalk.dim("The owner will be notified. You'll be able to push once they approve."),
        );
      } else {
        // Public dataset: nothing to grant.
        spinner.info(result.message);
        if (result.github_repo) {
          console.log();
          console.log(`  GitHub: https://github.com/${result.github_repo}`);
        }
      }
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to request access");
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

const COLLABORATOR_ATTEST_OPTION = "Confirm the collaborator attestation without a prompt";
const COLLABORATOR_ATTEST_HELP = `\n${accountCopy("collaborator.attestation.text")}\n`;

function collaboratorAccessOption(): Option {
  return new Option("--access <tier>", "Collaborator access tier")
    .choices([...COLLABORATOR_ACCESS])
    .default("read");
}

async function attestToCollaboratorGrant(
  access: CollaboratorAccess,
  attest?: boolean,
): Promise<CollaboratorGrantDecision | undefined> {
  console.log(accountCopy("collaborator.attestation.text"));
  if (!attest && !process.stdin.isTTY) {
    console.error(accountCopy("cli.collaborator.attest_required"));
    process.exitCode = 1;
    return;
  }
  if (!attest) {
    const { attested } = await inquirer
      .prompt<{ attested: boolean }>([
        { type: "confirm", name: "attested", message: "Do you attest to this?", default: false },
      ])
      .catch(() => ({ attested: false }));
    if (!attested) {
      console.error(accountCopy("cli.collaborator.attest_declined"));
      process.exitCode = 1;
      return;
    }
  }
  return { access, attestation: { version: COLLABORATOR_ATTESTATION_VERSION } };
}

function warnIfAccessUnconfirmed(access: CollaboratorAccess | undefined): void {
  if (!access) console.warn(accountCopy("cli.collaborator.access_unconfirmed"));
}

// Invite collaborator command
datasetCommand
  .command("invite")
  .description("Invite a user as collaborator to your dataset")
  .argument("<username>", "Username to invite")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .addOption(collaboratorAccessOption())
  .option("--attest", COLLABORATOR_ATTEST_OPTION)
  .addHelpText("before", COLLABORATOR_ATTEST_HELP)
  .addHelpText(
    "after",
    `
Description:
  Invite a NEMAR user as a collaborator to your dataset.
  Only dataset owners and admins can invite collaborators.
  The username and dataset id may be given in either order.

  Works for both public and private repositories.

Requirements:
  - NEMAR account (nemar auth login)
  - Dataset ownership or admin status

Examples:
  $ nemar dataset invite johndoe nm000104`,
  )
  .action(async (first, second, options: { access: CollaboratorAccess; attest?: boolean }) => {
    const args = requireUserDatasetArgs(first, second);
    if (!args) return;
    const { username, datasetId } = args;
    requireAuth();
    const decision = await attestToCollaboratorGrant(options.access, options.attest);
    if (!decision) return;

    const spinner = ora(`Inviting ${username} to ${datasetId}...`).start();

    try {
      const result = await inviteCollaborator(datasetId, username, decision);
      spinner.succeed(result.message);
      warnIfAccessUnconfirmed(result.access);
      // Only when GitHub was actually asked to send one: the accepting is the other person's.
      if (result.code === "sent" || result.code === "resent") {
        console.log(chalk.dim(`  ${accountCopy("cli.collaborator.invitee_hint")}`));
      }
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to invite user");
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

datasetCommand
  .command("collaborator-access")
  .description("Change a collaborator's dataset access")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .argument("<username>", "NEMAR username")
  .addArgument(
    new Argument("<access>", "Collaborator access tier").choices([...COLLABORATOR_ACCESS]),
  )
  .option("--attest", COLLABORATOR_ATTEST_OPTION)
  .addHelpText("before", COLLABORATOR_ATTEST_HELP)
  .addHelpText(
    "after",
    `
When a change to read takes effect:
  NEMAR gives no new upload access from that moment. Storage credentials the
  person already holds keep working until they expire, at most two hours
  after they were issued, because Amazon cannot end a single session early.
  In that time they can still upload to this dataset, and to no other.
  Removing a collaborator works the same way.`,
  )
  .action(
    async (rawDatasetId, username, access: CollaboratorAccess, options: { attest?: boolean }) => {
      const datasetId = String(rawDatasetId).toLowerCase();
      if (!isBoundedDatasetId(datasetId)) {
        failMessage(`Invalid dataset ID: ${rawDatasetId}`, { answered: true });
        return;
      }
      if (!refuseNonPathStep(username)) return;
      requireAuth();
      const decision = await attestToCollaboratorGrant(access, options.attest);
      if (!decision) return;
      try {
        const result = await changeCollaboratorAccess(datasetId, username, decision);
        if (result.access) {
          console.log(
            `Collaborator access for ${username} on ${datasetId} is now ${result.access}.`,
          );
        }
        warnIfAccessUnconfirmed(result.access);
        if (result.github) console.log(`GitHub role: ${result.github}`);
        if (result.github === "owed") console.warn(accountCopy("collaborator.access.github_owed"));
      } catch (error) {
        failMessage(error instanceof Error ? error.message : String(error), {
          answered: isAnswered(error),
        });
      }
    },
  );

/**
 * The GitHub handle cell of a collaborator row: the handle on the profile, and beside it the login
 * GitHub confirmed the grant for when the two differ (the profile was edited, or the account was
 * renamed). Both are printed as data; which one is right is the owner's to ask.
 */
function collaboratorHandleCell(collab: Collaborator): string {
  if (!collab.github_username) return "-";
  const handle = `@${collab.github_username}`;
  if (
    collab.github_login &&
    collab.github_login.toLowerCase() !== collab.github_username.toLowerCase()
  ) {
    return `${handle} (@${collab.github_login})`;
  }
  return handle;
}

/**
 * What GitHub shows for a collaborator, as the declared label for the stored state. A stored state
 * is what GitHub said and is printed whatever the profile holds now. A NULL state is "not checked
 * yet", never "has access" or "absent", unless the profile has no handle, in which case there is
 * nothing on GitHub to check. A state word this CLI does not know is printed as the server sent it.
 */
function collaboratorGithubLabel(collab: Collaborator): string {
  const state: string | null = collab.github_state ?? null;
  switch (state) {
    case "accepted":
      return accountCopy("collaborator.github.accepted");
    case "pending":
      // The stored time is SQLite's (`YYYY-MM-DD HH:MM:SS`, UTC); the day is its first ten
      // characters, which is how the invite route fills the same placeholder. With no stored
      // time the undated label is printed: a placeholder is never left unfilled.
      return collab.github_invited_at
        ? fillCopy(accountCopy("collaborator.github.pending"), {
            date: collab.github_invited_at.slice(0, 10),
          })
        : accountCopy("collaborator.github.pending_undated");
    case "expired":
      return accountCopy("collaborator.github.expired");
    case "absent":
      return accountCopy("collaborator.github.absent");
    case null:
      return collab.github_username
        ? accountCopy("collaborator.github.unchecked")
        : accountCopy("collaborator.github.no_handle");
    default:
      return state;
  }
}

/** The widest a name column grows; a longer value is cut so it cannot shift its row. */
const COLLABORATOR_NAME_COLUMN_MAX = 40;

/** `value` in exactly `width` columns: padded, or cut with an ellipsis when it is longer. */
function fitColumn(value: string, width: number): string {
  return value.length > width ? `${value.slice(0, width - 1)}…` : value.padEnd(width);
}

// List collaborators command
datasetCommand
  .command("collaborators")
  .description("List collaborators for a dataset")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option("--json", "Output as JSON for scripting")
  .addHelpText(
    "after",
    `
Description:
  List all collaborators who have access to a dataset, with what GitHub
  shows for each one's repository invitation.
  Only dataset owners and admins can view collaborators.

Examples:
  $ nemar dataset collaborators nm000104
  $ nemar dataset collaborators nm000104 --json`,
  )
  .action(async (datasetId, options) => {
    requireAuth();

    const spinner = ora(`Fetching collaborators for ${datasetId}...`).start();

    try {
      const result = await listCollaborators(datasetId);
      spinner.stop();

      if (options.json) {
        await writeJson(result, 2);
        return;
      }

      console.log();
      console.log(chalk.bold(`Collaborators for ${datasetId} (${result.count}):`));
      console.log();

      if (result.collaborators.length === 0) {
        console.log(chalk.dim("  No collaborators yet."));
        console.log();
        console.log(chalk.dim(`Invite users with: nemar dataset invite <username> ${datasetId}`));
        return;
      }

      // The two name columns are as wide as their longest value, up to a cap.
      const columnWidth = (label: string, values: string[]): number =>
        Math.min(
          COLLABORATOR_NAME_COLUMN_MAX,
          Math.max(label.length, ...values.map((v) => v.length)),
        );
      const userWidth = columnWidth(
        "Username",
        result.collaborators.map((c) => c.username),
      );
      const handleWidth = columnWidth("GitHub", result.collaborators.map(collaboratorHandleCell));

      // Table header
      const header = [
        "Username".padEnd(userWidth),
        "GitHub".padEnd(handleWidth),
        "Grant".padEnd(10),
        "Access".padEnd(6),
        "Granted".padEnd(12),
        "On GitHub",
      ].join("  ");
      console.log(chalk.dim(`  ${header}`));
      console.log(chalk.dim(`  ${"-".repeat(header.length)}`));

      for (const collab of result.collaborators) {
        const grantedDate = new Date(collab.granted_at).toLocaleDateString();
        const accessType = collab.access_type === "invited" ? "invited" : "requested";
        const row = [
          fitColumn(collab.username, userWidth),
          fitColumn(collaboratorHandleCell(collab), handleWidth),
          accessType.padEnd(10),
          (collab.access ?? "—").padEnd(6),
          grantedDate.padEnd(12),
          collaboratorGithubLabel(collab),
        ].join("  ");
        console.log(`  ${row}`);
      }
      if (result.github_state_stale === true) {
        console.log();
        console.log(chalk.yellow(`  ${accountCopy("collaborator.github.stale_note")}`));
      }
      console.log();
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to fetch collaborators");
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

// Remove collaborator command
datasetCommand
  .command("uninvite")
  .description("Remove a collaborator from your dataset")
  .argument("<username>", "Username to remove")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option("-y, --yes", "Skip the confirmation prompt")
  .addHelpText(
    "after",
    `
Description:
  Remove a collaborator from your dataset. Their upload access to the
  dataset ends. Only dataset owners and admins can remove collaborators.
  The username and dataset id may be given in either order.

  Asks for confirmation first. Without a terminal, pass --yes; otherwise
  nothing is removed.

Requirements:
  - NEMAR account (nemar auth login)
  - Dataset ownership or admin status

Examples:
  $ nemar dataset uninvite johndoe nm000104
  $ nemar dataset uninvite johndoe nm000104 --yes`,
  )
  .action(async (first, second, options) => {
    requireAuth();

    const args = requireUserDatasetArgs(first, second);
    if (!args) return;
    const { username, datasetId } = args;

    if (!refuseNonPathStep(username)) return;

    // Asked only at a terminal: with none there is nobody to ask, and a removal nobody confirmed
    // is refused instead of assumed.
    let confirmed = options.yes === true;
    if (!confirmed) {
      if (process.stdin.isTTY !== true) {
        console.error(chalk.red(accountCopy("cli.collaborator.not_removed")));
        console.error("There is no terminal to confirm at; pass --yes to remove without a prompt.");
        markReportedExit();
        process.exit(1);
      }
      confirmed = (await confirm(`Remove ${username} from ${datasetId}?`, {})) === "confirmed";
    }
    if (!confirmed) {
      console.log(chalk.dim(`Canceled. ${accountCopy("cli.collaborator.not_removed")}`));
      return;
    }

    const spinner = ora(`Removing ${username} from ${datasetId}...`).start();

    try {
      await removeCollaborator(datasetId, username);
      spinner.succeed(accountCopy("cli.collaborator.removed"));
    } catch (error) {
      if (error instanceof ApiError) {
        // The route's refusals put a word in `error` and the sentence in `message`, so the
        // sentence is printed whenever there is one. A backend without the route is the one
        // exception: the client has already worded that, and its `message` only names the route.
        const sentence = (error.rawBody as { message?: unknown } | undefined)?.message;
        spinner.fail(
          !isRouteNotFound(error) && typeof sentence === "string" ? sentence : error.message,
        );
        if (isAnswered(error)) markReportedExit();
      } else {
        spinner.fail("Failed to remove collaborator");
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

// The caller's own pending GitHub invitations to dataset repositories
datasetCommand
  .command("invitations")
  .description("List, and with --accept accept, your pending dataset invitations on GitHub")
  .option("--accept", "Accept each pending invitation that has not expired")
  .option("--dataset <dataset-id>", "Only the invitation for this dataset")
  .addHelpText(
    "after",
    `
Description:
  When a dataset owner invites you, GitHub sends you an invitation to the
  dataset's repository. This lists the invitations waiting for you, with
  the day each was sent, and --accept accepts them without opening GitHub.

  An expired invitation is listed but cannot be accepted. It uses your own
  GitHub credentials (GH_TOKEN, or the account gh is signed in as) and
  sends no GitHub credential or invitation to NEMAR.

Requirements:
  - GitHub CLI signed in as your account (gh auth login), or GH_TOKEN

Examples:
  $ nemar dataset invitations
  $ nemar dataset invitations --accept
  $ nemar dataset invitations --accept --dataset nm000104`,
  )
  .action(async (options: { accept?: boolean; dataset?: string }) => {
    // A `--dataset` that is given must name a dataset: an empty or mistyped value is refused
    // before anything is asked of GitHub, never read as "every invitation".
    let only: string | undefined;
    if (options.dataset !== undefined) {
      only = options.dataset.trim().toLowerCase();
      if (!isBoundedDatasetId(only)) {
        failMessage(`--dataset: "${options.dataset}" is not a dataset id (like nm000104).`, {
          answered: true,
        });
        return;
      }
    }

    const listed = await listDatasetInvitations();
    if (!listed.ok) {
      console.error(chalk.red(listed.error));
      // What to do about a refusal that is about the token. GitHub documents the classic scopes
      // for repository invitations (`repo:invite`, or `repo`); a 403 can also be a rate limit, so
      // the scope is offered as the thing to check, not as the cause.
      if (listed.status === 401) {
        console.error(
          "GitHub rejected the token. Sign in again with 'gh auth login', or set GH_TOKEN to a valid token.",
        );
      } else if (listed.status === 403) {
        console.error(
          "Check that the token can read your repository invitations: a classic token needs the 'repo:invite' or 'repo' scope ('gh auth status' shows the scopes).",
        );
      }
      // A missing token, a refusal and an unreachable GitHub are answers, not faults to report.
      if (listed.kind !== "unreadable") markReportedExit();
      process.exit(1);
    }
    const invitations =
      only === undefined
        ? listed.invitations
        : listed.invitations.filter((inv) => inv.datasetId.toLowerCase() === only);

    if (invitations.length === 0) {
      console.log(
        only === undefined
          ? accountCopy("cli.collaborator.invitations.none")
          : fillCopy(accountCopy("cli.collaborator.invitations.none_for_dataset"), { id: only }),
      );
      return;
    }

    let failed = false;
    let open = 0;
    for (const inv of invitations) {
      const cells = [inv.datasetId.padEnd(10), (inv.createdAt ?? "").slice(0, 10).padEnd(10)];
      // An expired invitation is never sent to GitHub: accepting it can only fail.
      if (inv.expired) {
        cells.push(accountCopy("cli.collaborator.invitations.expired"));
      } else if (options.accept) {
        const result = await listed.accept(inv.id);
        if (result.accepted) {
          cells.push(accountCopy("cli.collaborator.invitations.accepted"));
        } else {
          failed = true;
          cells.push(accountCopy("cli.collaborator.invitations.accept_failed"));
          if (result.error) cells.push(chalk.dim(`(${result.error})`));
        }
      } else {
        open += 1;
      }
      console.log(`  ${cells.join("  ").trimEnd()}`);
    }

    if (open > 0) {
      console.log();
      console.log(chalk.dim(accountCopy("cli.collaborator.accept_hint")));
    }
    if (failed) {
      markReportedExit();
      process.exit(1);
    }
  });

// ============================================================================
// Access Requests (owner/admin)
// ============================================================================

const accessCommand = new Command("access").description(
  "Review and decide collaborator access requests (owner/admin)",
);

accessCommand
  .command("list")
  .description("List access requests for a dataset")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option("--status <status>", "Filter by status: pending, approved, or denied", "pending")
  .option("--json", "Output as JSON for scripting")
  .addHelpText(
    "after",
    `
Description:
  List users who have requested collaborator access to a private dataset.
  Only the dataset owner or an admin can view requests. Defaults to pending.

Examples:
  $ nemar dataset access list nm000104
  $ nemar dataset access list nm000104 --status approved`,
  )
  .action(async (datasetId, options) => {
    requireAuth();

    const status = options.status as string;
    if (!["pending", "approved", "denied"].includes(status)) {
      console.log(chalk.red("Error: --status must be one of pending, approved, denied"));
      process.exit(1);
    }

    const spinner = ora(`Fetching access requests for ${datasetId}...`).start();

    try {
      const result = await listAccessRequests(
        datasetId,
        status as "pending" | "approved" | "denied",
      );
      spinner.stop();

      if (options.json) {
        await writeJson(result, 2);
        return;
      }

      console.log();
      console.log(
        chalk.bold(`Access requests for ${datasetId} (${result.status}): ${result.count}`),
      );
      console.log();

      if (result.requests.length === 0) {
        console.log(chalk.dim("  None."));
        console.log();
        return;
      }

      const header = ["Username", "GitHub", "Status", "Requested"].join("  ");
      console.log(chalk.dim(`  ${header}`));
      console.log(chalk.dim(`  ${"-".repeat(header.length)}`));
      for (const req of result.requests) {
        const reqDate = new Date(req.created_at).toLocaleDateString();
        const row = [
          req.username.padEnd(10),
          `@${req.github_username}`.padEnd(15),
          req.status.padEnd(10),
          reqDate,
        ].join("  ");
        console.log(`  ${row}`);
      }
      console.log();
      if (result.status === "pending" && result.count > 0) {
        console.log(
          chalk.dim(`Approve with: nemar dataset access approve <username> ${datasetId}`),
        );
      }
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to fetch access requests");
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

function collaboratorApproveCommand(): Command {
  return new Command("approve")
    .description("Approve a pending access request")
    .argument("<username>", "Username to approve")
    .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
    .addOption(collaboratorAccessOption())
    .option("--attest", COLLABORATOR_ATTEST_OPTION)
    .addHelpText("before", COLLABORATOR_ATTEST_HELP)
    .addHelpText("before", "Run as nemar dataset approve or nemar dataset access approve.\n")
    .addHelpText(
      "after",
      `
Description:
  Grant a user collaborator access after they requested it.
  Only the dataset owner or an admin can approve.
  The username and dataset id may be given in either order.

Examples:
  $ nemar dataset approve johndoe nm000104 --attest
  $ nemar dataset access approve johndoe nm000104 --attest`,
    )
    .action(async (first, second, options: { access: CollaboratorAccess; attest?: boolean }) => {
      const args = requireUserDatasetArgs(first, second);
      if (!args) return;
      const { username, datasetId } = args;
      if (!refuseNonPathStep(username)) return;
      requireAuth();
      const decision = await attestToCollaboratorGrant(options.access, options.attest);
      if (!decision) return;

      const spinner = ora(`Approving ${username} for ${datasetId}...`).start();
      try {
        const result = await approveAccessRequest(datasetId, username, decision);
        spinner.succeed(result.message);
        warnIfAccessUnconfirmed(result.access);
      } catch (error) {
        if (error instanceof ApiError) {
          spinner.fail(error.message);
        } else {
          spinner.fail("Failed to approve access request");
          console.log(chalk.red(`  ${(error as Error).message}`));
        }
        process.exit(1);
      }
    });
}

accessCommand.addCommand(collaboratorApproveCommand());
datasetCommand.addCommand(collaboratorApproveCommand());

accessCommand
  .command("deny")
  .description("Deny a pending access request")
  .argument("<username>", "Username to deny")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .addHelpText(
    "after",
    `
Description:
  Reject a pending access request. The user is not granted access and may
  request again later. Only the dataset owner or an admin can deny.
  The username and dataset id may be given in either order.

Examples:
  $ nemar dataset access deny johndoe nm000104`,
  )
  .action(async (first, second) => {
    requireAuth();

    const args = requireUserDatasetArgs(first, second);
    if (!args) return;
    const { username, datasetId } = args;
    if (!refuseNonPathStep(username)) return;

    const spinner = ora(`Denying ${username} for ${datasetId}...`).start();
    try {
      const result = await denyAccessRequest(datasetId, username);
      spinner.succeed(result.message);
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to deny access request");
        console.log(chalk.red(`  ${(error as Error).message}`));
      }
      process.exit(1);
    }
  });

datasetCommand.addCommand(accessCommand);

// ============================================================================
// Publication Workflow
// ============================================================================

const publishCommand = new Command("publish").description("Publication workflow management");

/** The warning for an anonymous release the server did not echo back as anonymous. */
function printAnonymousNotConfirmed(datasetId: string): void {
  console.log(
    chalk.yellow(
      "\n  WARNING: you asked for an anonymous release, but the server did not confirm it.",
    ),
  );
  console.log(
    chalk.yellow(
      `  Run 'nemar dataset publish status ${datasetId}' and check the Anonymous line before an admin approves it.`,
    ),
  );
}

/** The options of `publish request` that carry a resubmission note (ADR 0139, decision 5). */
interface NoteOptions {
  note?: string;
  noteFile?: string;
}

/** A refusal of what was typed for the note: said plainly, nothing is sent, and it is no bug. */
function refuseNote(sentence: string): never {
  console.log(chalk.red(`Error: ${sentence}`));
  console.log(chalk.dim(`  ${RESUBMISSION_NOTE_NOT_REQUESTED}`));
  markUsageExit();
  process.exit(1);
}

/**
 * The note to send with a publication request, or none (ADR 0139, decision 5).
 *
 * A note given with `--note` or `--note-file` is read by the one rule the Worker applies
 * (`readResubmissionNote`) and refused here before anything is sent. With neither flag, the dataset's
 * last request is read: when it was DENIED and not withdrawn, a terminal is asked once (Enter
 * skips) and a session with no terminal is told a note can be added, and goes on without one. A
 * request that cannot be read changes nothing: the request itself will say what is wrong.
 */
async function settleResubmissionNote(
  datasetId: string,
  options: NoteOptions,
): Promise<string | undefined> {
  if (options.note !== undefined && options.noteFile !== undefined) {
    refuseNote(RESUBMISSION_NOTE_FLAGS_EXCLUSIVE);
  }
  let given = options.note;
  if (options.noteFile !== undefined) {
    try {
      given = readFileSync(options.noteFile, "utf8");
    } catch {
      refuseNote(resubmissionNoteFileUnreadable(clip(options.noteFile, 200)));
    }
  }
  if (given !== undefined) {
    const read = readResubmissionNote(given);
    if (!read.ok) refuseNote(RESUBMISSION_NOTE_REFUSAL_SENTENCES[read.refusal]);
    return read.note ?? undefined;
  }

  let previous: Awaited<ReturnType<typeof getPublishStatus>>;
  try {
    previous = await getPublishStatus(datasetId);
  } catch {
    return undefined;
  }
  if (previous.status !== "denied" || previous.withdrawn === true) return undefined;
  // A request closed for license evidence was not denied (ADR 0139 decision 7, amendment of
  // 2026-11-28): there is no decision to answer, so no note is asked for.
  if (previous.closed_outcome === LICENSE_EVIDENCE_NEEDED) return undefined;
  if (process.stdin.isTTY !== true) {
    console.log(chalk.dim(`  ${RESUBMISSION_NOTE_OFFER}`));
    return undefined;
  }
  const day = (previous.denied_at ?? "").slice(0, 10) || "an earlier date";
  // A rule-breaking answer is asked again by the prompt itself, with the rule's own sentence. The
  // author is passed as the status answer gave it: an older backend sends none, and the question
  // then names nobody rather than an administrator.
  // Ctrl+C at inquirer 9's prompt does not reject it: the prompt's own handler signals this
  // process with SIGINT (`baseUI.onForceClose`), which Bun may not deliver before the event loop
  // drains, and the command then ends with exit code 0 as if nothing had been asked. So this
  // listens on the same readline interface, after inquirer's, and exits 130 itself (the code of a
  // walked-away prompt, which the exit hook does not read as a failure to report).
  const asking = inquirer.prompt<{ value: string }>([
    {
      type: "input",
      name: "value",
      message: resubmissionPrompt(day, previous.denied_by_kind ?? null),
      validate: (typed: string) => {
        const check = readResubmissionNote(typed);
        return check.ok ? true : RESUBMISSION_NOTE_REFUSAL_SENTENCES[check.refusal];
      },
    },
  ]);
  // `rl` is protected in inquirer's types and public at run time.
  (asking.ui as unknown as { rl: NodeJS.EventEmitter }).rl.on("SIGINT", () => {
    console.log(chalk.dim(`\n  ${RESUBMISSION_NOTE_CANCELLED}`));
    process.exit(130);
  });
  const { value } = await asking;
  const read = readResubmissionNote(value);
  return read.ok ? (read.note ?? undefined) : undefined;
}

publishCommand
  .command("request")
  .description("Request publication of a dataset")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .addHelpText(
    "after",
    `
Description:
  Submit a publication request to make your private dataset publicly accessible.
  NEMAR admins will be notified and can approve or deny your request.

  Once approved, your dataset will:
  - Become publicly visible on GitHub
  - Receive a permanent DOI via Zenodo
  - Have tag protection enabled (prevents version manipulation)
  - Have S3 Object Lock enabled (prevents data deletion)

  While it is being published, its files may move to public storage. That can take
  hours for a large dataset: downloads work meanwhile, and uploads are refused
  until it is done. 'nemar dataset publish status <dataset-id>' says where it is.
  A clone you made before needs nothing: 'nemar dataset get', 'push' and 'update'
  take the new place by themselves.

  You can only have one active publication request per dataset.

  After a denial, add a note for the reviewer (--note <text>, or --note-file
  <path>): what changed, or why the decision was wrong. At most 2000 characters,
  line breaks allowed, no other control characters. At a terminal the command
  asks for one when the last request was denied (a withdrawal does not count);
  elsewhere it says a note can be added and goes on. Only administrators read it.

  BIDS validation runs on GitHub after the upload. A request made before it has
  completed is recorded, and NEMAR continues it once validation passes.
  Check validation with: nemar dataset ci <dataset-id>

  License evidence comes first. When the dataset's upstream data has a license
  that does not allow this copy (see 'nemar dataset license-check'), and no
  evidence is recorded for it, the request is refused and nothing is recorded:
  the command says what evidence to send, from whom, to support@nemar.org.
  Once an administrator has recorded it (you will get a reply on the ticket),
  request publication again.

  For a redistribution deposit, the upstream source in your deposit attestation
  is set from dataset_description.json SourceDatasets when it names a source
  SourceDatasets does not; the command says when it does, and NEMAR keeps the
  value you attested at upload beside it, for the reviewers. To correct it,
  correct SourceDatasets and request publication again.

Exit status:
  0  the request was recorded (or is waiting on BIDS validation)
  ${LICENSE_EVIDENCE_EXIT_CODE}  refused: license evidence is needed first (nothing was recorded)
  1  any other refusal or failure

Status Flow:
  requested → approving → published (or denied)

Anonymous deposit (--anonymous):
  For submission to a double-blind venue. The data is released exactly as any
  public dataset is -- listed, browsable and downloadable -- while your identity
  is withheld: the repository stays private, the DOI stays reserved, and nothing
  NEMAR publishes names you. Reviewers follow the ordinary dataset URL.

  Blind your own dataset_description.json first (Authors: ["Anonymous"]); NEMAR
  cannot scrub the files you wrote. When the paper is accepted, restore the real
  Authors and request publication again WITHOUT the flag: that is what ends
  anonymity and publishes the record for real.

  Only available before a dataset has ever been published. Retracting an
  attribution that is already public is not something NEMAR can deliver.

Examples:
  $ nemar dataset publish request nm000104
  $ nemar dataset publish request nm000104 --anonymous   # blind, for review
  $ nemar dataset publish request nm000104 --note "Added the missing participants.tsv"
  $ nemar dataset publish status nm000104     # Check request status`,
  )
  .option("--anonymous", "Release the data with your identity withheld until publication")
  .option(
    "--note <text>",
    "Tell the reviewer what changed, or why a denial was wrong (at most 2000 characters)",
  )
  .option("--note-file <path>", "Read the note from a file instead of the command line")
  .action(async (datasetId, options: { anonymous?: boolean } & NoteOptions) => {
    requireAuth();

    // Settled before the spinner starts, so a question at a terminal is not drawn over by it.
    const note = await settleResubmissionNote(datasetId, options);

    const spinner = ora(
      options.anonymous
        ? `Requesting anonymous release for ${datasetId}...`
        : `Requesting publication for ${datasetId}...`,
    ).start();

    try {
      const result = await requestPublication(datasetId, { anonymous: options.anonymous, note });
      spinner.succeed(result.message);
      if (note !== undefined && result.resubmission_note_recorded === true) {
        console.log(chalk.dim(`  ${RESUBMISSION_NOTE_RECORDED}`));
      } else if (note !== undefined) {
        // The server did not confirm it (an older backend, or a note lost on the way): said, so
        // the depositor does not rely on a reviewer having read what was never stored.
        console.log(chalk.yellow(`  ${RESUBMISSION_NOTE_NOT_CONFIRMED}`));
      }
      const derived = result.upstream_source_derived;
      if (typeof derived?.current === "string") {
        const previous =
          typeof derived.previous === "string"
            ? plain(stripVTControlCharacters(derived.previous))
            : "";
        const current = plain(stripVTControlCharacters(derived.current));
        console.log(chalk.dim(`  ${upstreamSourceDerivedLine(previous || null, current)}`));
      }
      // Printed from the server's ECHO, not from the flag that was typed. A
      // request whose body never arrived would otherwise succeed with a
      // message indistinguishable from a correct one, and the depositor would
      // find out when their name appeared on the published record.
      const anonymityUnconfirmed = options.anonymous === true && result.anonymous !== true;
      if (anonymityUnconfirmed) {
        printAnonymousNotConfirmed(datasetId);
      } else if (result.anonymous === true) {
        console.log(
          chalk.dim(
            "\n  Your identity will be withheld: the repository stays private, the DOI stays\n" +
              "  reserved, and NEMAR names nobody until you publish without --anonymous.",
          ),
        );
      }
      // Epic #1610 phase 4: the screen's state as the backend worded it.
      const screen = result.identifier_screen;
      if (screen) {
        console.log();
        for (const line of identifierScreenLines(screen)) console.log(line);
      }
      // What happens next, in neutral words that name no finding, verdict or
      // date warning (ADR 0090, amendment "what an accepted request is told"): the screen runs after
      // this request and its verdict is bound to a commit, so the outcome is
      // read from `publish status` or the mail, never guessed at here. Made
      // from the shared definition rather than read off the response, so every
      // accepted request prints it whatever the Worker's version; a refused
      // one threw above and prints its own text.
      console.log();
      for (const line of publicationRequestNotice(datasetId)) console.log(`  ${line}`);
      // An anonymous release that was not confirmed would be published under
      // the real name, so a script must not read this run as a success.
      if (anonymityUnconfirmed) process.exit(1);
    } catch (error) {
      if (isCiPendingBlock(error)) {
        // Not an error: the request IS recorded, and the server re-checks it
        // and continues once BIDS validation passes. Said in the info style and
        // left to exit 0, so a script does not retry it and a depositor does
        // not read it as a rejection. A validation FAILURE is a different
        // reason and takes the error path below.
        spinner.info(ciPendingHeadline(error.blockReason));
        // The command to run again takes its `--anonymous` from what was
        // typed, never from the server's echo, which may be missing.
        for (const line of ciPendingHint(datasetId, options.anonymous === true)) {
          console.log(line);
        }
        const ciUrl = ciUrlOf(error);
        if (ciUrl) console.log(`  CI: ${ciUrl}`);
        // What was recorded, not what was typed: the recorded request is the
        // one an administrator later approves.
        const recorded = (error.rawBody as { anonymous?: unknown } | undefined)?.anonymous;
        if (options.anonymous && recorded !== true) {
          printAnonymousNotConfirmed(datasetId);
          process.exit(1);
        }
        return;
      }
      if (error instanceof ApiError && error.code === LICENSE_EVIDENCE_NEEDED) {
        // ADR 0139, decision 7 (amendment of 2026-11-28): license evidence comes before the
        // request. Nothing was recorded; the server's message says what to send, from whom and
        // where, and to request again once it is recorded. Its own exit code, so a script can tell.
        const body = (error.rawBody ?? {}) as { evidence_request?: unknown };
        spinner.fail(licenseEvidenceRefusalHeadline(datasetId));
        if (typeof body.evidence_request === "string") {
          console.log(`\n  ${chalk.yellow("License evidence:")}`);
          console.log(`    ${plain(body.evidence_request)}`);
        } else {
          console.log(chalk.dim(`  ${plain(error.message)}`));
        }
        console.log(
          chalk.dim("\n  Check the lineage of a local copy: nemar dataset license-check --help"),
        );
        process.exit(LICENSE_EVIDENCE_EXIT_CODE);
      }
      if (error instanceof ApiError) {
        spinner.fail(error.message);
        console.log(chalk.dim(`  ${error.message}`));
        if (error.statusCode === 409) {
          console.log(chalk.dim("  Use 'nemar dataset publish resend' to remind admins."));
        } else if (error.statusCode === 403) {
          console.log(chalk.dim("  Only the dataset owner can request publication."));
        } else if (error.statusCode === 422) {
          // Submission-minimums rejection (#1087): print each stated reason
          // and the policy it comes from, so the fix is actionable here.
          const details = error.details as { reasons?: string[]; policy_url?: string } | undefined;
          if (details?.reasons?.length) {
            console.log(`\n  ${chalk.red("Not accepted for publication:")}`);
            for (const reason of details.reasons) {
              console.log(`    ${chalk.red("-")} ${reason}`);
            }
            if (details.policy_url) {
              console.log(chalk.dim(`\n  Policy: ${details.policy_url}`));
            }
            console.log(
              chalk.dim("  Fix the items above, then re-run 'nemar dataset publish request'."),
            );
          }
        }
      } else {
        spinner.fail("Failed to request publication");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.dim(`  Error details: ${msg}`));
      }
      process.exit(1);
    }
  });

publishCommand
  .command("status")
  .description("Check publication status of a dataset")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .addHelpText(
    "after",
    `
Description:
  Check the status of your publication request and see progress through
  the approval workflow.

Possible Statuses:
  requested  - Waiting for admin review
  approving  - Admin is running the publication process
  published  - Dataset is now public with DOI
  denied     - Request was denied (includes reason)
               A request you took back with 'nemar dataset publish withdraw' is
               stored as denied too; this command shows it as "withdrawn".

Steps in Approval Process:
   1. CI check          - Verify BIDS validation passes
   2. Make public       - Change repository visibility
   3. S3 public read    - Grant public read access to S3 data
   4. Tag protection    - Prevent version manipulation
   5. Create DOI        - Create concept DOI (EZID/Zenodo)
   6. Update metadata   - Update from BIDS description
   7. Update README     - Add DOI badge and citation
   8. Create tag        - Create version tag
   9. Create release    - Create GitHub release
  10. Upload to Zenodo  - Upload archive (if Zenodo provider)
  11. Publish DOI       - Make DOI public (permanent)
  12. S3 lock           - Enable Object Lock for data preservation
  13. Generate archive  - Create downloadable zip
  14. Notify user       - Send publication confirmation email

Examples:
  $ nemar dataset publish status nm000104`,
  )
  .action(async (datasetId) => {
    requireAuth();

    const spinner = ora(`Checking publication status for ${datasetId}...`).start();

    try {
      const result = await getPublishStatus(datasetId);
      spinner.stop();

      console.log(`\n${chalk.cyan("Publication Status:")} ${datasetId}\n`);

      const statusColors: Record<string, typeof chalk.green> = {
        published: chalk.green,
        denied: chalk.red,
        approving: chalk.yellow,
      };
      // A withdrawal is stored as a finished request, so older backends and
      // clients read it as "denied"; this one says what it was.
      const withdrawn = result.status === "denied" && result.withdrawn === true;
      const statusColor = withdrawn ? chalk.yellow : statusColors[result.status] || chalk.dim;

      console.log(`  Status: ${statusColor(withdrawn ? "withdrawn" : result.status)}`);

      // #1408: which of the two runs was recorded. Printed on both values,
      // because a depositor who typed --anonymous needs to see the word before
      // an admin approves, and one who did not needs to see that a stale flag
      // from an earlier request is not about to conceal them.
      if (result.anonymous === true) {
        console.log(
          `  Anonymous: ${chalk.yellow("yes")} ${chalk.dim("(identity withheld; repository stays private, DOI stays reserved)")}`,
        );
      } else if (result.anonymous === false) {
        console.log(
          `  Anonymous: ${chalk.dim("no")} ${chalk.dim("(published under your name, with a resolving DOI)")}`,
        );
      }

      if (result.requested_at) {
        console.log(`  Requested: ${chalk.dim(result.requested_at)}`);
      }
      if (result.requested_by) {
        console.log(`  Requested by: ${chalk.dim(result.requested_by)}`);
      }

      if (withdrawn) {
        console.log(
          chalk.dim(
            `\n  You withdrew this request. Request again with: nemar dataset publish request ${datasetId}`,
          ),
        );
      } else if (result.status === "denied" && result.closed_outcome === LICENSE_EVIDENCE_NEEDED) {
        // Closed for license evidence (ADR 0139, decision 7, amendment of 2026-11-28), not denied:
        // what to send is printed under "License evidence" below, in the server's words.
        console.log(`\n  ${chalk.yellow(`The request is ${LICENSE_EVIDENCE_CLOSED_LINE}.`)}`);
      } else if (result.status === "denied" && result.denied_reason) {
        // An agent denial writes its reason codes comma-joined; expand each known code with its
        // sentence and keep unknown parts as they are. Any other denial (an administrator's) is
        // free text, so print it exactly as stored rather than splitting it at its commas.
        const reason =
          result.denied_by_kind === "agent"
            ? result.denied_reason
                .split(",")
                .map((part) => {
                  const code = part.trim();
                  return isOneOf(REASON_CODES, code) ? `${code} (${REASONS[code].sentence})` : code;
                })
                .join("; ")
            : result.denied_reason;
        console.log(`\n  ${chalk.red("Reason:")} ${reason}`);
      }

      // A request waiting on validation has had no screen yet, because the
      // screen starts when validation passes and the request is released; the
      // backend words that absence as "NOT RUN for this request", in red, which
      // reads as a fault in a state that is only waiting.
      const pendingReason =
        result.status === "blocked" && isCiPendingReason(result.block_reason)
          ? result.block_reason
          : undefined;
      // Epic #1610 phase 4: the identifier screen, in the backend's words.
      const screenLines = pendingReason ? [] : identifierScreenLines(result.identifier_screen);
      if (screenLines.length > 0) {
        console.log();
        for (const line of screenLines) console.log(line);
      }

      // ADR 0139, decision 7 (amendment of 2026-11-25): what license evidence to send, and where,
      // or that it was recorded; in the server's words.
      const licenseLines = result.license_permission_lines ?? [];
      if (licenseLines.length > 0) {
        console.log(`\n  ${chalk.yellow("License evidence:")}`);
        for (const line of licenseLines) console.log(`    ${plain(line)}`);
      }

      // ADR 0139, decision 9: the record of the newest automated review, in the server's words.
      const recordLines = result.review_record_lines ?? [];
      if (recordLines.length > 0) {
        console.log(`\n  ${chalk.cyan("Automated review record:")}`);
        for (const line of recordLines) console.log(`    ${plain(line)}`);
      }

      // Blocked requests: surface WHY (e.g. BIDS validation pending/failed) plus
      // the CI link and what to do next. A request that is blocked only because
      // validation has not finished is a pending state, not a failure: it is
      // said the way `publish request` says it (info, not red, no "re-request"
      // from the server's message) and clears on its own once CI passes. Any
      // other reason stays a red block.
      if (pendingReason) {
        console.log(`\n  ${chalk.cyan("ℹ")} ${ciPendingHeadline(pendingReason)}`);
        for (const line of ciPendingHint(datasetId, result.anonymous === true)) console.log(line);
        if (result.ci_url) console.log(`  ${chalk.dim("CI:")} ${result.ci_url}`);
      } else if (result.status === "blocked") {
        if (result.message) {
          console.log(`\n  ${chalk.red("Blocked:")} ${result.message}`);
        } else if (result.block_reason) {
          console.log(`\n  ${chalk.red("Blocked:")} ${result.block_reason}`);
        }
        // Itemized submission-minimums failures persisted at request time
        // (#1087), so the status view stays as specific as the rejection.
        if (result.reasons?.length) {
          for (const reason of result.reasons) {
            console.log(`    ${chalk.red("-")} ${reason}`);
          }
          if (result.policy_url) {
            console.log(chalk.dim(`  Policy: ${result.policy_url}`));
          }
        }
        if (result.ci_url) {
          console.log(`  ${chalk.dim("CI:")} ${result.ci_url}`);
        }
        const again = `nemar dataset publish request ${datasetId}${result.anonymous === true ? " --anonymous" : ""}`;
        console.log(
          chalk.dim(
            `  This re-checks automatically once CI passes; or re-run '${again}' to retry now.`,
          ),
        );
      }

      // Non-blocking pre-screen advisory (#756): a concern to address, but it
      // does NOT block the request (yellow, not red).
      if (result.advisory?.source === "prescreen") {
        console.log(`\n  ${chalk.yellow("Pre-screen advisory")} ${chalk.dim("(non-blocking):")}`);
        for (const reason of result.advisory.reasons) {
          console.log(`    ${chalk.yellow("-")} ${reason}`);
        }
        if (result.advisory.issue_url) {
          console.log(chalk.dim(`    ${result.advisory.issue_url}`));
        }
      }

      if (result.status === "approving") {
        // Source of truth is `shared/publication-steps.ts` (re-exported by
        // src/lib/api/publish.ts), shared with the backend orchestrator.
        // Showing fewer steps here than the backend actually runs (the legacy
        // list missed enrichment_check, version_doi, sync_nemar) made the
        // status display claim "all steps complete" while the backend was
        // still running -- exactly the visibility gap #284 calls out.
        //
        // And showing MORE than it runs is the mirror of that bug (#1447): an
        // anonymous release skips several steps, so rendering every one left
        // this display permanently short of its own total on a release that had
        // finished. Stated without a count on purpose -- the count changed
        // inside this very PR, from 11 to 12, when `version_doi` came off the
        // skip list. `anonymous` is already on the response, printed two lines
        // above, so the right list was in hand and unused.
        const steps = stepsForRelease(result.anonymous === true);
        const completed = result.steps_completed || [];
        const total = steps.length;
        console.log("\n  Steps:");
        steps.forEach((step, idx) => {
          // A run that a server without this step began, or a dataset that had nothing to move, records
          // it late or never; what comes after it cannot run before it is settled.
          const done =
            completed.includes(step) ||
            (step === "s3_promote" && completed.includes("s3_public_read"));
          const isCurrent = result.current_step === step;
          const icon = done
            ? chalk.green("[x]")
            : isCurrent
              ? chalk.yellow("[>]")
              : chalk.dim("[ ]");
          const label = step.replace(/_/g, " ");
          const stepNum = `[${String(idx + 1).padStart(2, " ")}/${total}]`;
          console.log(
            `    ${icon} ${chalk.dim(stepNum)} ${label}${isCurrent && result.last_error ? chalk.red(` (error: ${result.last_error})`) : ""}`,
          );
        });
      }

      if (result.promotion) {
        console.log(
          `\n  ${chalk.cyan("Moving to public storage:")} ${plain(result.promotion.state)}`,
        );
        const { pass, done, total } = result.promotion;
        if (pass && done) {
          console.log(`    Pass ${plain(String(pass))}: ${promotionAmounts(done, total ?? null)}`);
        }
        if (result.promotion.quiet) {
          console.log(
            `    Nobody has worked on it for some minutes. An administrator goes on with it: nemar admin dataset publish approve ${datasetId} --resume`,
          );
        }
        if (result.promotion.reason) {
          console.log(
            `    Stopped at ${plain(result.promotion.phase ?? "an unknown step")}: ${plain(result.promotion.reason)}`,
          );
        }
        // Not in a workflow's log: the dataset is not published yet.
        if (result.promotion.key && !isCiEnvironment(process.env)) {
          console.log(`    File: ${plain(result.promotion.key)}`);
        }
        console.log(
          chalk.dim("    Downloads work meanwhile; uploads are refused until it is published."),
        );
      }

      if (result.status === "published" && result.approved_at) {
        console.log(`  Published: ${chalk.dim(result.approved_at)}`);
      }

      console.log();
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
        console.log(chalk.dim(`  ${error.message}`));
      } else {
        spinner.fail("Failed to check publication status");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.dim(`  Error details: ${msg}`));
      }
      process.exit(1);
    }
  });

publishCommand
  .command("resend")
  .description("Resend publication request notification to admins")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .addHelpText(
    "after",
    `
Description:
  Resend the publication request notification email to all NEMAR admins.
  Use this if admins haven't responded to your original request.

  This does NOT create a duplicate request - it only sends a reminder
  email for your existing publication request.

When to Use:
  - Admins haven't responded after several days
  - You want to remind admins about your pending request
  - Your request status is still "requested"

Examples:
  $ nemar dataset publish resend nm000104`,
  )
  .action(async (datasetId) => {
    requireAuth();

    const spinner = ora(`Resending notification for ${datasetId}...`).start();

    try {
      const result = await resendPublishNotification(datasetId);
      spinner.succeed(result.message);
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
        console.log(chalk.dim(`  ${error.message}`));
        if (error.statusCode === 404) {
          console.log(chalk.dim("  Publication request not found for this dataset."));
        }
      } else {
        spinner.fail("Failed to resend notification");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.dim(`  Error details: ${msg}`));
      }
      process.exit(1);
    }
  });

/** The backend's own `code` of an error body (`error` itself is the sentence for these routes). */
function withdrawErrorCode(error: ApiError): string | undefined {
  const body = error.rawBody;
  if (typeof body === "object" && body !== null && "code" in body) {
    const code = (body as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

publishCommand
  .command("withdraw")
  .description("Take back your publication request (it ends as a withdrawn request; no admin step)")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option(YES_OPTION, YES_DESCRIPTION)
  .option(NO_OPTION, NO_DESCRIPTION)
  .addHelpText(
    "after",
    `
Description:
  Take back your own publication request. It ends as a "withdrawn request":
  no administrator has to approve that, and nothing about the dataset changes.
  The dataset stays as it was, and you can request publication again whenever
  you are ready ('nemar dataset publish request <dataset-id>', with or without
  --anonymous).

  This is not 'nemar admin dataset withdraw', which takes a broken published dataset
  out of the catalog.

  Only the dataset owner can withdraw the request, even though an administrator
  may file a publication request on someone else's dataset. An administrator
  ends a request with 'nemar admin dataset publish deny'.

  It works while the request is waiting for review ("requested") or held on a
  fix ("blocked"), as long as publishing has not started. Once an administrator
  has started publishing it ("approving"), or an earlier run already changed
  something (even if the request was later held again), it is too late: ask the
  administrator to stop. A dataset that is already published stays published.

Examples:
  $ nemar dataset publish withdraw nm000104
  $ nemar dataset publish withdraw nm000104 --yes`,
  )
  .action(async (datasetId: string, options: ConfirmOptions) => {
    requireAuth();

    const confirmResult = await confirm(
      `Withdraw the publication request for ${datasetId}?`,
      options,
    );
    if (confirmResult !== "confirmed") {
      console.log(chalk.dim(confirmResult === "declined" ? "Skipped" : "Cancelled"));
      return;
    }

    const spinner = ora(`Withdrawing the publication request for ${datasetId}...`).start();

    try {
      await withdrawPublishRequest(datasetId);
      spinner.succeed(`Publication request withdrawn for ${datasetId}`);
      console.log(
        chalk.dim(`  Request again any time: nemar dataset publish request ${datasetId}`),
      );
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
        // Keyed on the backend's own code, never on its wording: a missing
        // dataset, or a backend without the route, carries no such code.
        const code = withdrawErrorCode(error);
        // The Worker's refusal, or its 404 for a backend that does not have this route yet, is
        // the command's answer: exit 1 without the invitation to attach the log to a new issue.
        if (isAnswered(error)) markReportedExit();
        if (code === "no_active_request") {
          console.log(chalk.dim("  There is no active publication request for this dataset."));
        } else if (code === "withdraw_too_late") {
          console.log(
            chalk.dim("  Your request was left as it was. Ask an administrator if it should stop."),
          );
        }
      } else {
        spinner.fail("Failed to withdraw the publication request");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.dim(`  Error details: ${msg}`));
      }
      process.exit(1);
    }
  });

datasetCommand.addCommand(publishCommand);

/**
 * When the main service could not say whether it has a dataset (an error, not a 404), the data
 * hosts are not asked: a dataset it does hold must not be looked for elsewhere on a guess.
 */
function printNoDataHostFallback(datasetId: string): void {
  if (isDataHostDatasetId(datasetId) && isAuthenticated()) {
    console.log(
      chalk.dim("  Data hosts were not asked: the main service did not say it lacks this dataset."),
    );
    console.log(chalk.dim("  Try again, or use --host <origin> to read from one data host."));
  }
}

/**
 * Clone a dataset from an authenticated NEMAR data host (ADR 0114).
 *
 * `onlyHost` is the value of `--host`: it must be a data host this CLI allows, and only that
 * host is asked. Without it every allowed host is asked in order and the first that lets this
 * account read the dataset is used. Returns true when a host had the dataset (the clone was
 * attempted and its outcome printed, exiting non-zero on failure), false when none did.
 */
async function cloneViaDataHost(
  datasetId: string,
  options: { output?: string },
  onlyHost?: string,
): Promise<boolean> {
  let only: VettedOrigin | undefined;
  if (onlyHost !== undefined) {
    const origin = vetDataHostOrigin(onlyHost);
    if (origin === null) {
      console.log(
        chalk.red(
          `Error: ${clip(onlyHost, 100)} is not a data host this CLI sends your API key to.`,
        ),
      );
      console.log(
        chalk.dim(`  Allowed: ${allowedDataHosts().join(", ") || "none for the API in use"}`),
      );
      console.log(chalk.dim("  NEMAR_DATA_HOSTS adds https origins (for staging)."));
      process.exit(1);
    }
    only = origin;
    if (!isDataHostDatasetId(datasetId)) {
      console.log(chalk.red(`Error: ${clip(datasetId, 40)} is not a dataset id on a data host.`));
      console.log(chalk.dim("  A dataset id is two or three letters and six digits."));
      process.exit(1);
    }
  }

  const apiKey = getConfig().apiKey;
  if (!apiKey) {
    console.error(chalk.red("Error: Reading from a data host needs your NEMAR API key."));
    console.error(chalk.dim("  Run 'nemar auth login' first."));
    process.exit(1);
  }
  for (const entry of rejectedDataHostEntries()) {
    console.log(
      chalk.yellow(
        `  Ignoring NEMAR_DATA_HOSTS entry ${clip(entry, 60)}: not an https origin, or a production host while the API is not production.`,
      ),
    );
  }

  const spinner = ora(`Looking for ${datasetId} on ${only ?? "NEMAR data hosts"}...`).start();
  const lookup: DataHostLookup = await findDatasetOnDataHosts(
    datasetId,
    apiKey,
    only ? [only] : allowedDataHosts(),
  );
  if (!lookup.found) {
    spinner.stop();
    for (const host of lookup.refused) {
      console.error(chalk.yellow(`  ${host} did not accept your API key. Run 'nemar auth login'.`));
    }
    for (const { origin, detail } of lookup.unreachable) {
      console.error(chalk.yellow(`  Could not get an answer from ${origin} (${detail}).`));
    }
    if (only) console.error(chalk.red(`Error: Dataset ${datasetId} not found on ${only}`));
    return false;
  }
  const { origin, name } = lookup.found;
  spinner.succeed(`Found: ${name ? clip(name, 100) : datasetId} (${origin})`);

  const outputPath = resolve(options.output || datasetId);
  if (existsSync(outputPath)) {
    console.log(chalk.red(`Error: Path already exists: ${outputPath}`));
    process.exit(1);
  }

  let helper: string;
  try {
    helper = credentialHelperCommand();
  } catch (error) {
    if (!(error instanceof CredentialHelperError)) throw error;
    console.log(chalk.red(`Error: ${error.message}`));
    process.exit(1);
  }

  const cloneSpinner = ora("Cloning dataset...").start();
  const result = await cloneFromDataHost(lookup.found.origin, datasetId, outputPath, helper);
  if (!result.success) {
    cloneSpinner.fail("Clone failed");
    console.log(chalk.red(`  ${result.error}`));
    process.exit(1);
  }
  cloneSpinner.succeed("Dataset cloned");

  if (await declaresNemarRemote(outputPath)) {
    console.log(chalk.dim("  Data remote enabled for data downloads"));
  } else if (!specialRemoteOnPath()) {
    // git-annex enables the remote by running its program, so a program it cannot find is the
    // likely reason none is enabled.
    console.log(
      chalk.yellow(
        "  Warning: git-annex-remote-nemar is not on your PATH, so git-annex could not enable the data remote.",
      ),
    );
    console.log(
      chalk.dim("  It is installed with the nemar CLI; check that its bin directory is on PATH."),
    );
  } else {
    console.log(
      chalk.yellow(
        "  This dataset does not declare a data remote yet, so data files cannot be fetched.",
      ),
    );
  }

  console.log();
  console.log(`  Location: ${chalk.cyan(outputPath)}`);
  console.log();
  console.log(chalk.dim("Data files are not downloaded yet. To get them:"));
  console.log(chalk.dim(`  cd ${outputPath}`));
  console.log(chalk.dim("  nemar dataset get"));
  return true;
}

// Clone command
datasetCommand
  .command("clone")
  .description("Clone a dataset from NEMAR")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000104)")
  .option("-o, --output <path>", "Output directory (default: ./<dataset-id>)")
  .option(
    "--host <origin>",
    "Read the dataset from this authenticated NEMAR data host (must be on the CLI's list)",
  )
  .addHelpText(
    "after",
    `
Description:
  Clone a NEMAR dataset repository with git-annex initialized.
  Data files are not downloaded; use 'nemar dataset get' afterward.

  Private datasets require authentication (nemar auth login) and are
  only accessible to the owner or designated collaborators.

  A dataset that NEMAR's main service does not list may be held on an
  authenticated NEMAR data host. If you are signed in (nemar auth login; a
  signed-out run never asks a data host), the CLI then asks each data host
  on its list whether you can read the dataset, and clones it from the
  first that says yes (--host asks one host only, and needs you signed in
  too). If the main service itself fails, no data host is asked. The CLI sends
  your API key to listed data hosts only, through a git credential helper
  set for that host in the clone (the key itself is never stored in the
  clone), and fetches data files with the git-annex-remote-nemar special
  remote. NEMAR_DATA_HOSTS adds https origins to the list, for staging.

Requirements:
  - git-annex installed
  - NEMAR account (for private datasets)

Examples:
  $ nemar dataset clone nm000104
  $ nemar dataset clone nm000104 -o ./my-dataset
  $ nemar dataset clone np000001 --host https://<data host>`,
  )
  .action(async (datasetId, options) => {
    // Check required tools first
    await checkPrerequisitesForCommand("clone");

    let spinner = ora("Checking prerequisites...").start();
    const prereqs = await checkDownloadPrerequisites();

    if (!prereqs.allPassed) {
      spinner.fail("Prerequisites check failed");
      for (const error of prereqs.errors) {
        console.log(chalk.red(`  - ${error}`));
      }
      process.exit(1);
    }
    spinner.succeed("Prerequisites OK");

    // `--host` names one data host and skips the main service.
    if (options.host) {
      const handled = await cloneViaDataHost(datasetId, options, options.host);
      if (!handled) process.exit(1);
      return;
    }

    // Resolve dataset ID to repo URL
    spinner = ora(`Resolving dataset ${datasetId}...`).start();
    let repoUrl: string;
    let datasetVisibility: string;
    try {
      const dataset = await getDataset(datasetId);
      if (!dataset.github_repo || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(dataset.github_repo)) {
        spinner.fail("Dataset has no valid GitHub repository");
        console.log(chalk.red(`  Received: ${dataset.github_repo || "(empty)"}`));
        process.exit(1);
      }
      repoUrl = `https://github.com/${dataset.github_repo}.git`;
      datasetVisibility = dataset.visibility;
      spinner.succeed(`Found: ${dataset.name}`);
    } catch (error) {
      if (error instanceof ApiError && (error.statusCode === 404 || error.statusCode === 400)) {
        // Not one the main service knows: it may be held on an authenticated data host.
        if (isDataHostDatasetId(datasetId) && isAuthenticated()) {
          spinner.stop();
          if (await cloneViaDataHost(datasetId, options)) return;
        }
        spinner.fail(`Dataset ${datasetId} not found`);
        console.log(chalk.red(`Error: Dataset ${datasetId} not found`));
        console.log(chalk.dim(`  ${error.message}`));
      } else if (
        error instanceof ApiError &&
        (error.statusCode === 401 || error.statusCode === 403)
      ) {
        spinner.fail("Not authorized");
        console.error(chalk.red(`Error: Not authorized to access dataset ${datasetId}`));
        console.error(chalk.dim("  Run 'nemar auth login' to authenticate."));
      } else if (error instanceof ApiError) {
        spinner.fail("Failed to resolve dataset");
        console.log(chalk.red(`Error: ${error.message}`));
        printNoDataHostFallback(datasetId);
      } else {
        spinner.fail("Failed to resolve dataset");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.red(`Error: ${msg}`));
        printNoDataHostFallback(datasetId);
      }
      process.exit(1);
    }

    const outputPath = resolve(options.output || datasetId);
    if (existsSync(outputPath)) {
      console.log(chalk.red(`Error: Path already exists: ${outputPath}`));
      process.exit(1);
    }

    // For private datasets, fetch temporary S3 download credentials.
    const cloneAccess = await fetchPrivateDatasetCreds(datasetId, datasetVisibility);
    const cloneS3Creds = cloneAccess?.credentials;

    spinner = ora("Cloning dataset...").start();
    const result = await cloneDataset(repoUrl, outputPath);
    if (!result.success) {
      spinner.fail("Clone failed");
      console.log(chalk.red(`  ${result.error}`));
      process.exit(1);
    }

    spinner.succeed("Dataset cloned");

    // Enable S3 remote if available (new datasets have it; old ones use web URLs)
    const s3Enable = await enableS3Remote(outputPath, "nemar-s3", cloneS3Creds, cloneAccess?.place);
    if (s3Enable.enabled) {
      console.log(chalk.dim("  S3 remote enabled for data downloads"));
    } else if (!s3Enable.success) {
      console.log(chalk.yellow(`  Warning: Could not enable S3 remote: ${s3Enable.error}`));
    }

    // Clear cached credentials to prevent stale STS tokens
    if (cloneS3Creds) {
      await clearAnnexCredentials(outputPath);
    }

    console.log();
    console.log(`  Location: ${chalk.cyan(outputPath)}`);
    console.log();
    console.log(chalk.dim("Data files are not downloaded yet. To get them:"));
    console.log(chalk.dim(`  cd ${outputPath}`));
    console.log(chalk.dim("  nemar dataset get"));
  });

// Get command
datasetCommand
  .command("get")
  .description("Download annexed data files for the current dataset")
  .argument("[files...]", "Specific files/paths to get (default: all)")
  .option("-j, --jobs <number>", "Parallel download streams", "4")
  .option("--stimuli", "Include stimuli/ content (skipped by default; can be large)")
  .option("--derivatives", "Include derivatives/ content (skipped by default; can be large)")
  .option("--all", "Fetch all annexed keys across all commits (including historical versions)")
  .option(
    "--skip-port-check",
    "Skip the porting-in-progress check (use if falsely blocked on an OpenNeuro-sourced dataset)",
  )
  .option(
    "--require-complete",
    "Exit non-zero if any file is unavailable from the archive (for strict pipelines)",
  )
  .option(
    "--no-verify",
    "Skip git-annex checksum verification for this run only (size is still checked)",
  )
  .addHelpText(
    "after",
    `
Description:
  Download data files from the remote for a cloned dataset.
  Must be run inside a git-annex dataset directory.

  For private datasets, credentials are fetched automatically
  if you are logged in (nemar auth login).

  In a clone from an authenticated NEMAR data host, files are fetched through
  the git-annex-remote-nemar special remote with your stored API key; sign in
  first (nemar auth login).

  By default, content under stimuli/ and derivatives/ is skipped because
  these folders can be very large. Pass --stimuli or --derivatives to
  fetch them. When you supply explicit file paths, the path itself is
  treated as the filter and the default-skip is not applied.

  --no-verify runs git-annex with checksum verification off for this call
  only (never written to git config), trading the hash check for speed on a
  trusted link. Size is still checked: a truncated or wrong-size file is
  still rejected, but wrong content at the right size is not caught.

Examples:
  $ nemar dataset get                       # Get all files (skips stimuli/derivatives)
  $ nemar dataset get --stimuli             # Get all files including stimuli/
  $ nemar dataset get --stimuli --derivatives  # Get everything
  $ nemar dataset get --all                 # Every version's content (for screen --committed)
  $ nemar dataset get sub-01/eeg/           # Get specific directory
  $ nemar dataset get stimuli/              # Explicit path: fetches stimuli/
  $ nemar dataset get *.edf -j 8            # Get EDF files with 8 streams
  $ nemar dataset get --no-verify           # Skip checksum verification (size still checked)`,
  )
  .action(async (files, options) => {
    const cwd = process.cwd();

    const paths = files.length > 0 ? files : undefined;

    // `--all` takes only options, so its invalid combinations are refused on the
    // arguments alone, before any git, git-annex, dataset lookup or credential
    // work. This keeps the refusal cheap and lets the CLI test exercise it
    // without a git or git-annex repository on disk.
    if (options.all) {
      if (paths) {
        console.error(chalk.red("Error: --all cannot be combined with specific file paths"));
        process.exit(1);
      }
      // With --all git-annex reports keys, not files: --no-verify's size re-check
      // has no path to re-stat, and the partial summary can name no file. Refuse
      // the combination rather than silently run a get that drops the guarantee.
      if (options.verify === false) {
        console.error(chalk.red("Error: --all cannot be combined with --no-verify"));
        process.exit(1);
      }
    }

    if (!(await isGitAnnexDataset(cwd))) {
      console.log(chalk.red("Error: Not inside a git-annex dataset directory"));
      console.log(chalk.dim("Use 'nemar dataset clone <id>' first, then cd into the dataset."));
      process.exit(1);
    }

    const jobs = Number.parseInt(options.jobs, 10);
    if (Number.isNaN(jobs) || jobs < 1) {
      console.log(chalk.red("Error: --jobs must be a positive integer"));
      process.exit(1);
    }

    // A clone from an authenticated data host is read through git-annex-remote-nemar with the
    // stored API key (ADR 0114): no download credentials, no dataset lookup at the main service.
    const dataHostClone = await detectDataHostClone(cwd);
    if (dataHostClone) {
      if (!isAuthenticated()) {
        console.error(chalk.red("Error: This dataset is on an authenticated data host."));
        console.error(chalk.dim("Run 'nemar auth login' first."));
        process.exit(1);
      }
      if (!(await declaresNemarRemote(cwd))) {
        console.log(
          chalk.yellow("This clone declares no data remote, so files cannot be fetched."),
        );
        console.log(
          chalk.dim(
            "  Once the dataset declares it, 'git fetch' then 'git annex init' here enables it.",
          ),
        );
        process.exit(1);
      }
      if (!specialRemoteOnPath()) {
        console.log(chalk.red("Error: git-annex-remote-nemar is not on your PATH."));
        console.log(chalk.dim("  It is installed with the nemar CLI; check its bin directory."));
        process.exit(1);
      }
    }

    // Detect dataset ID and check if private (needs authenticated S3 creds)
    let getCreds: Awaited<ReturnType<typeof requestDownloadCredentials>> | null = null;
    const getDatasetId = dataHostClone ? null : await getDatasetIdFromRemote(cwd);
    if (getDatasetId) {
      let dsInfo: Awaited<ReturnType<typeof getDataset>> | null = null;
      let apiReachable = true;
      try {
        dsInfo = await getDataset(getDatasetId);
      } catch (err) {
        // Only fall through to offline mode for true network failures (statusCode 0).
        // Auth and authorization failures must surface so the user can re-login;
        // silencing them produced cryptic git-annex errors instead of "run nemar auth login".
        if (err instanceof ApiError && err.statusCode !== 0) {
          if (err.statusCode === 401 || err.statusCode === 403) {
            console.error(chalk.red(`✖ ${err.message}`));
            console.error(chalk.dim("  Run 'nemar auth login' or 'nemar auth regenerate-key'."));
            process.exit(1);
          }
          throw err;
        }
        apiReachable = false;
      }

      // OpenNeuro-sourced datasets only get their git-annex S3 objects after
      // the import workflow's final push (which carries the .nemar/metadata.json
      // commit). If the marker commit is missing locally, the porting matrix
      // job is still mid-flight — `git annex get` will fail with a cryptic
      // "remote unavailable" error. Bail early with a clear retry hint.
      // See nemarOrg/nemar-cli#460.
      //
      // When the API is unreachable, fall back to reading source from the local
      // .nemar/metadata.json so the check still works offline.
      if (!options.skipPortCheck) {
        let isOpenNeuroDerived = dsInfo?.source === "openneuro";
        if (!apiReachable && !isOpenNeuroDerived) {
          const localMeta = join(cwd, ".nemar", "metadata.json");
          if (existsSync(localMeta)) {
            try {
              const parsed = JSON.parse(readFileSync(localMeta, "utf-8")) as {
                source?: string;
              };
              isOpenNeuroDerived = parsed.source === "openneuro";
            } catch {
              // Malformed local metadata; skip port check
            }
          }
        }
        if (isOpenNeuroDerived) {
          const marker = await detectImportMarker(cwd);
          // "unknown" = git unavailable or non-git dir; skip port check and let git-annex handle it
          if (marker === "absent") {
            console.log(chalk.yellow("Porting still in progress."));
            console.log(
              chalk.dim(
                "  This dataset is being imported from OpenNeuro. Data files are not yet available.",
              ),
            );
            console.log(chalk.dim("  Wait 5–30 minutes (depending on dataset size), then retry."));
            console.log(chalk.dim("  Run 'nemar dataset status <id>' to track progress."));
            console.log(
              chalk.dim(
                "  Pass --skip-port-check to bypass this check if you are certain porting is complete.",
              ),
            );
            process.exit(1);
          }
        }
      }

      if (dsInfo && dsInfo.visibility !== "public") {
        if (!isAuthenticated()) {
          console.error(chalk.red("Error: This is a private dataset. Authentication required."));
          console.error(chalk.dim("Run 'nemar auth login' first."));
          process.exit(1);
        }
        const credSpinner = ora("Requesting download credentials...").start();
        try {
          getCreds = await requestDownloadCredentials(getDatasetId);
          credSpinner.succeed(credentialsReceivedLine("Download", getCreds.credentials.expiration));
        } catch (error) {
          credSpinner.fail("Failed to get download credentials");
          console.error(chalk.red(`  ${(error as Error).message}`));
          if (!(error instanceof StorageLocationError)) {
            console.error(
              chalk.dim("Private datasets require authentication. Run 'nemar auth login' first."),
            );
          }
          process.exit(1);
        }
      }
    }

    const getS3Creds = getCreds ? toS3Credentials(getCreds.credentials) : undefined;

    // Enable the main service's remote if available (idempotent); a data host clone has none.
    if (!dataHostClone) {
      const s3Enable = await enableS3Remote(cwd, "nemar-s3", getS3Creds, getCreds?.s3);
      if (!s3Enable.success && !s3Enable.enabled) {
        console.log(chalk.yellow(`  Warning: Could not enable S3 remote: ${s3Enable.error}`));
      }
    }

    const filter = chooseGetFilter(paths, {
      stimuli: options.stimuli,
      derivatives: options.derivatives,
    });
    const matchArgs = filter.args.length > 0 ? filter.args : undefined;

    // Print skip/summary lines first so the user sees them even when the
    // filtered precount is empty (e.g., a dataset whose only annex content
    // lives under stimuli/). --all applies no stimuli/derivatives filter, so in
    // place of the filter summary it says so.
    if (options.all) {
      console.log(
        chalk.dim(
          "  --all gets every annexed key of every commit, stimuli/ and derivatives/ included.",
        ),
      );
    } else {
      for (const line of filter.summary) {
        console.log(chalk.dim(`  ${line}`));
      }
    }

    // Pre-count pending files+bytes scoped to the same paths the get will use.
    // `--all` fetches historical keys across all commits, which HEAD-scoped
    // pre-counting cannot see; skip pre-count and early-return when `--all` is set.
    const pending = options.all ? null : await countPendingDownload(cwd, paths, matchArgs);

    if (pending && pending.fileCount === 0) {
      console.log(chalk.green("All data files already present"));
      if (getCreds) {
        await clearAnnexCredentials(cwd);
      }
      return;
    }

    const desc = options.all
      ? "Getting all annexed keys (including historical commits)..."
      : paths
        ? `Getting ${paths.length} path(s)${pending ? ` (${pending.fileCount} files, ${formatBytesCli(pending.totalBytes)})` : ""}...`
        : `Getting all data files${pending ? ` (${pending.fileCount} files, ${formatBytesCli(pending.totalBytes)})` : ""}...`;
    console.log(chalk.bold(desc));

    const tracker = new DownloadProgressTracker(pending?.fileCount ?? 0, pending?.totalBytes ?? 0);

    // See the download command's identical comment: Commander negates
    // `--no-verify` onto an implicit `verify` default of true.
    const noVerify = options.verify === false;

    const result = await getDatasetData(cwd, {
      jobs,
      paths,
      credentials: getS3Creds,
      objectsPrefix: getCreds?.s3.prefix,
      extraArgs: matchArgs,
      requireComplete: Boolean(options.requireComplete),
      all: Boolean(options.all),
      noVerify,
      onProgress: (line) => tracker.processLine(line),
    });
    if (!result.success) {
      // Counts are honest on the failure arm too: --require-complete can fail
      // a run that still landed files, and the tracker should say so.
      tracker.finish(result.filesDownloaded);
      console.log(chalk.red(`  ${result.error}`));
      // Print before exiting: a no-verify mismatch is carried on every
      // outcome arm (#1525 review round 3), and this is the failure arm.
      printNoVerifyMismatches(result.noVerifyMismatches);
      if (getCreds) {
        await clearAnnexCredentials(cwd);
      }
      process.exit(1);
    }

    tracker.finish(result.filesDownloaded);

    // Clear cached S3 credentials so future operations request fresh tokens
    if (getCreds) {
      await clearAnnexCredentials(cwd);
    }

    if (result.outcome === "partial") {
      printPartialRetrieval(result);
    } else if (result.filesDownloaded === 0) {
      console.log(chalk.green("All data files already present"));
    } else {
      console.log(chalk.green(`Downloaded ${result.filesDownloaded} file(s)`));
    }
    printNoVerifyMismatches(result.noVerifyMismatches);
    if (noVerify) printNoVerifyNotice(result.unsizedFiles);
  });

// Shared action handler for commit/save
async function commitAction(options: { message: string }) {
  const cwd = process.cwd();

  if (!(await isGitAnnexDataset(cwd))) {
    console.log(chalk.red("Error: Not inside a git-annex dataset directory"));
    process.exit(1);
  }

  const spinner = ora("Saving changes...").start();
  const result = await saveDataset(cwd, options.message);

  if (!result.success) {
    spinner.fail("Save failed");
    console.log(chalk.red(`  ${result.error}`));
    process.exit(1);
  }

  spinner.succeed("Changes saved");
}

// Commit command
datasetCommand
  .command("commit")
  .description("Stage and commit changes in the current dataset")
  .option("-m, --message <msg>", "Commit message", "Save changes")
  .addHelpText(
    "after",
    `
Description:
  Stage all changes (git add -A) and commit them. Large files are
  automatically handled by git-annex based on the dataset's largefiles config.

Tip:
  After committing, use 'nemar dataset push' for private datasets
  or 'nemar dataset update' for public datasets.

Examples:
  $ nemar dataset commit
  $ nemar dataset commit -m "Add new EEG recordings"`,
  )
  .action(commitAction);

// Save command (alias for commit)
datasetCommand
  .command("save")
  .description("Stage and commit changes (alias for commit)")
  .option("-m, --message <msg>", "Commit message", "Save changes")
  .addHelpText(
    "after",
    `
Description:
  Stage all changes (git add -A) and commit them. Large files are
  automatically handled by git-annex based on the dataset's largefiles config.

  This command is an alias for 'nemar dataset commit'.

Tip:
  After committing, use 'nemar dataset push' for private datasets
  or 'nemar dataset update' for public datasets.

Examples:
  $ nemar dataset save
  $ nemar dataset save -m "Add new EEG recordings"`,
  )
  .action(commitAction);

function printBranchProtectionSuggestions(): void {
  console.log("  Options:");
  console.log(`    ${chalk.cyan("nemar dataset update")}          Update via PR (recommended)`);
  console.log(`    ${chalk.cyan("nemar dataset push --pr")}       Push branch + create PR`);
}

// Push command
datasetCommand
  .command("push")
  .description("Push commits and data to remotes")
  .option("-j, --jobs <number>", "Parallel upload streams for S3", "4")
  .option("--no-s3", "Skip pushing data to S3 remote")
  .option("--pr", "Create a pull request after pushing")
  .option(
    "-t, --title <title>",
    "Pull request title (with --pr; required, asked for at a terminal)",
  )
  .option(
    "-b, --body <body>",
    "Pull request body, what changed and why (with --pr; required, asked for at a terminal)",
  )
  .addHelpText(
    "after",
    `
Description:
  Push git commits to GitHub (main + git-annex branches) and optionally
  copy annexed data to the S3 remote.

  With --pr, creates a pull request after pushing the current branch.
  The title (-t) and the body (-b) are required: a reviewer reads them, and
  so does NEMAR's automated review, so say in plain words what changed and
  why. Placeholder text, an empty value, a pasted hash or JSON, and a title
  with a citation in it, an author and a year such as Lee2019 or a DOI,
  anywhere in it, are refused. At a terminal the command asks for what you
  leave out; without one it refuses, before anything is pushed.

  S3 push uses temporary credentials from the NEMAR API, so sending data
  needs a sign-in. When the API does not answer, the push uses the AWS
  credentials in the environment, but only if NEMAR still says where the
  dataset is stored and this clone's remote stores there. Otherwise it stops
  before it copies anything. With no data to send, only git is pushed.

Note:
  Direct push to main works for private datasets only. For public
  datasets with branch protection, use 'nemar dataset update' instead,
  or use 'push --pr' to push to a branch and create a PR.

Examples:
  $ nemar dataset push
  $ nemar dataset push --no-s3      # Git only, skip S3
  $ nemar dataset push -j 8         # More parallel S3 streams
  $ nemar dataset push --pr -t "Add new recordings" -b "Adds the second session for sub-01 to sub-05."`,
  )
  .action(async (options) => {
    const cwd = process.cwd();

    await checkPrerequisitesForCommand("push");

    if (!(await isGitAnnexDataset(cwd))) {
      console.log(chalk.red("Error: Not inside a git-annex dataset directory"));
      process.exit(1);
    }

    // Public datasets have branch protection enabled; warn early instead of a cryptic git error
    const currentBranchName = await getCurrentBranch(cwd);
    const isOnMain =
      currentBranchName === "main" ||
      currentBranchName === "master" ||
      (currentBranchName?.startsWith("adjusted/main") ?? false);

    // With --pr the title and the body are settled before anything is pushed: a data push can
    // take hours, and it must not end in "now say what this pull request is". Only a branch that
    // will get a pull request needs them; on main the pull request is skipped below.
    let prText: Required<PrTextGiven> | undefined;
    if (options.pr && currentBranchName && !isTrunkBranch(currentBranchName)) {
      prText = await settlePushPrText(options);
    }
    if (isOnMain && !options.pr) {
      const pushDatasetIdCheck = await getDatasetIdFromRemote(cwd);
      if (pushDatasetIdCheck && isAuthenticated()) {
        try {
          const dsInfo = await getDataset(pushDatasetIdCheck);
          if (dsInfo.visibility === "public") {
            console.log(chalk.red("Error: This dataset is public with branch protection."));
            console.log(chalk.red("  Direct push to main is not allowed."));
            printBranchProtectionSuggestions();
            process.exit(1);
          }
        } catch {
          // API call failed (network, 404, etc.); fall through and let git report errors
        }
      }
    }

    // #2141: copy annex content to S3 FIRST (if enabled and a remote exists),
    // with the upload's renewing, location-log-driven copy; git is pushed only after it
    // succeeds, so the pushed git-annex branch already records the copies.
    let spinner: ReturnType<typeof ora>;
    let s3PushFailed = false;
    // Set when the copy went through and the size check is what stopped the push (#1934).
    let sizeCheckStopped: "size_check_failed" | "unverifiable" | null = null;
    // Set when a copy that stopped may have changed what the location log records at the remote
    // (a file sent, a record withdrawn or registered): git alone is then not offered.
    let pushLogChanged = false;
    // What this push vouches for when git-annex 10.20261113 or later has left a special remote
    // unverified (#2675): nemar-s3 as the backend's S3 configuration for this dataset names it,
    // once upload credentials came with one, laid over the remotes NEMAR expects of any clone of
    // the dataset. Empty leaves only those defaults.
    let pushExpected: ExpectedRemotes = {};
    if (options.s3 !== false) {
      const s3Remotes = await getAnnexS3Remotes(cwd);
      const remoteName = await selectAnnexS3Remote(cwd, s3Remotes);
      if (remoteName) {
        if (s3Remotes.length > 1) {
          const others = s3Remotes.filter((r) => r !== remoteName).join(", ");
          console.log(
            chalk.dim(`  Multiple S3 remotes available; using ${remoteName} (skipped: ${others})`),
          );
        }
        const jobs = Number.parseInt(options.jobs, 10);
        if (Number.isNaN(jobs) || jobs < 1) {
          console.log(chalk.red("Error: --jobs must be a positive integer"));
          process.exit(1);
        }

        // Get STS credentials for S3 upload
        const pushDatasetId = await getDatasetIdFromRemote(cwd);
        let pushCreds: Awaited<ReturnType<typeof requestUploadCredentials>> | null = null;
        let credError: unknown = null;
        if (pushDatasetId && isAuthenticated()) {
          spinner = ora("Requesting upload credentials...").start();
          try {
            pushCreds = await requestUploadCredentials(pushDatasetId);
            spinner.succeed(credentialsReceivedLine("Upload", pushCreds.credentials.expiration));
          } catch (error) {
            credError = error;
            spinner.warn(`Could not get upload credentials: ${errorDetail(error)}`);
          }
        }

        // Without NEMAR's credentials the location log says whether there is anything to send. When there
        // is not, nothing needs a place to go to, and git is pushed as it would be after a copy.
        let nothingToSend = false;
        if (!pushCreds) {
          const explain = (reason: string, advice: string): void => {
            console.log(chalk.red(`Error: ${reason}`));
            console.log(
              `  Nothing was copied or pushed. ${advice ? `${advice} ` : ""}To push the git changes without the data, run 'nemar dataset push --no-s3'.`,
            );
          };
          const stop = (reason: string, advice: string): never => {
            explain(reason, advice);
            process.exit(1);
          };
          let held: Awaited<ReturnType<typeof listUnsentHere>>;
          try {
            held = await listUnsentHere(cwd, remoteName);
          } catch (error) {
            return stop(`Could not read what ${remoteName} already has: ${errorDetail(error)}`, "");
          }
          nothingToSend = held.unsent.length === 0;
          if (nothingToSend) {
            console.log(chalk.dim(`  No data to send to ${remoteName}; pushing git only.`));
            if (held.nowhere > 0) {
              console.log(
                chalk.yellow(
                  `  ${held.nowhere} data file(s) are recorded neither here nor at ${remoteName}, so this clone cannot send them.`,
                ),
              );
            }
          } else if (!pushDatasetId) {
            stop(
              "no NEMAR dataset id could be read from the origin remote, so NEMAR cannot say where its data goes.",
              `If this is not a NEMAR dataset, copy the data with 'git annex copy --to ${remoteName}'.`,
            );
          } else if (!isAuthenticated()) {
            explain(
              `${held.unsent.length} data file(s) are not at ${remoteName} yet, and you are not signed in.`,
              "Sign in with 'nemar auth login' and run the push again.",
            );
            process.exit(1);
          } else if (
            credError instanceof ApiError &&
            credError.statusCode === 403 &&
            /collaborator/i.test(credError.message)
          ) {
            // The backend returns 403 when the user is authenticated but is not
            // a NEMAR collaborator on this dataset. Detect that and call
            // request-access once. Under the publish-gated model (epic #713)
            // this no longer auto-grants: a public dataset needs an invite (or a
            // PR), and a private dataset queues a request for the owner to
            // approve — so the push cannot complete in this run; we report the
            // next step instead of retrying credentials that will still 403.
            spinner = ora("Requesting collaborator access...").start();
            try {
              const accessResult = await requestDatasetAccess(pushDatasetId);
              if (accessResult.action === "requested") {
                spinner.fail("Upload requires collaborator access");
                console.log(
                  chalk.yellow(
                    `  Access request submitted for ${pushDatasetId}; the owner must approve it before you can push. Retry once approved.`,
                  ),
                );
              } else {
                spinner.fail("Upload requires write access");
                console.log(
                  chalk.yellow(
                    `  ${pushDatasetId} is public; ask the owner to invite you ('nemar dataset invite') for write access, or fork and open a PR.`,
                  ),
                );
              }
            } catch (retryError) {
              spinner.fail(`Could not request access: ${errorDetail(retryError)}`);
            }
            s3PushFailed = true;
          } else if (!isTransientRenewError(credError) || isUploadRefused(credError)) {
            // The server answered, and the answer is no: other credentials do not change it.
            stop(
              `NEMAR refused upload credentials for ${pushDatasetId}: ${errorDetail(credError)}`,
              "",
            );
          } else {
            // The server did not answer about the upload, so the environment's AWS keys may be used, but
            // only where it says the dataset is stored, and only when it says that this place takes uploads
            // now. Those keys are confined to no prefix, a clone can be older than the server's record
            // (ADR 0194), and the place of a private dataset can be open to anyone.
            const named = await askObjectsPlace(pushDatasetId, { forUpload: true });
            if ("unknown" in named && isUploadRefused(named.unknown)) {
              stop(`NEMAR refused uploads to ${pushDatasetId}: ${errorDetail(named.unknown)}`, "");
            } else if ("unknown" in named) {
              stop(
                `NEMAR did not confirm where ${pushDatasetId} is stored: ${errorDetail(named.unknown)}`,
                isTransientRenewError(named.unknown) && !isPrepublishNotPrivate(named.unknown)
                  ? "Try again later."
                  : "",
              );
            } else if (named.storageLocation === "promoting") {
              stop(
                `NEMAR is moving ${pushDatasetId} to public storage, and nothing may be added to it meanwhile.`,
                "Run the push again when its publication is finished.",
              );
            } else if (
              named.storageLocation === "migrating" ||
              named.storageLocation === "returning"
            ) {
              stop(
                `NEMAR is moving ${pushDatasetId} to the storage for unpublished data, and nothing may be added to it meanwhile.`,
                "Run the push again in some hours.",
              );
            } else if (
              named.storageLocation !== "public" &&
              named.storageLocation !== "prepublish"
            ) {
              stop(
                `NEMAR did not say whether ${pushDatasetId} takes new data at the moment.`,
                "Try again later.",
              );
            } else if (!named.acceptsUploads) {
              stop(
                `NEMAR did not confirm that ${pushDatasetId}, which is not public, takes uploads now, so AWS keys from the environment are not used.`,
                "Try again later; if this comes back, write to support@nemar.org.",
              );
            } else {
              const problem = await placeProblemAfterFetch(cwd, remoteName, named.place);
              if (problem) {
                stop(
                  `NEMAR did not confirm that ${remoteName} is where this dataset is stored: ${problem}.`,
                  "",
                );
              }
              const missing = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].filter(
                (name) => !process.env[name],
              );
              if (missing.length > 0) {
                stop(
                  `there are no upload credentials from NEMAR, and none in the environment (${missing.join(" and ")} unset).`,
                  "Try again later.",
                );
              }
              console.log(chalk.yellow("  Falling back to environment credentials."));
              pushExpected = expectedFromS3Config(named.place);
            }
          }
        }

        if (!s3PushFailed && !nothingToSend) {
          const s3Creds = pushCreds ? toS3Credentials(pushCreds.credentials) : undefined;
          if (pushCreds) {
            pushExpected = expectedFromS3Config(pushCreds.s3, awsCredentialEnv(s3Creds));
            // Before anything is vouched for, because a dataset that moved since this clone was made
            // has its new place on origin's git-annex branch, which this takes.
            const misplaced = await placeProblemAfterFetch(cwd, remoteName, pushCreds.s3);
            if (misplaced) {
              console.log(chalk.red(`Error: ${misplaced}`));
              console.log(
                chalk.yellow(sizeCheckStopLine("unverifiable", "'nemar dataset push'", false)),
              );
              process.exit(1);
            }
          }
          // Before the first transfer, so a remote NEMAR will not vouch for stops the push
          // here rather than after hours of copying; a no-op on a git-annex without the gate.
          const vouched = await verifyExpectedRemotes(cwd, pushExpected);
          if (!vouched.ok) {
            console.log(chalk.red(`Error: ${vouched.error}`));
            process.exit(1);
          }

          if (pushCreds && pushDatasetId) {
            const copied = await copyDataWithLease({
              cwd,
              remoteName,
              jobs,
              creds: pushCreds,
              datasetId: pushDatasetId,
            });
            if (!copied.success) {
              s3PushFailed = true;
              sizeCheckStopped = copied.kind ?? null;
              pushLogChanged = copied.logChanged;
            }
          } else {
            spinner = ora(`Copying data to S3 (${remoteName})...`).start();
            // No NEMAR credentials (environment AWS credentials): one copy, with no listing and so
            // no size check, but `--fast`, so a record an earlier run withdrew for a wrong-size
            // object is sent again rather than recorded present from a HEAD (#1934).
            let s3Result: Awaited<ReturnType<typeof copyToAnnexRemote>>;
            try {
              s3Result = await copyToAnnexRemote(cwd, remoteName, jobs, s3Creds, { fast: true });
            } finally {
              if (pushCreds) await clearAnnexCredentials(cwd);
            }
            if (!s3Result.success) {
              spinner.fail("S3 push failed");
              console.log(chalk.red(`  ${s3Result.error}`));
              s3PushFailed = true;
              // git-annex recorded what it sent or reported at the remote; output it could not read
              // may hide either.
              pushLogChanged =
                s3Result.filesSent > 0 ||
                s3Result.filesCopied > 0 ||
                s3Result.output !== "understood";
            } else {
              // This path cannot say more than what git-annex reported: its presence check
              // accepts an object of any length, and the listing that compares sizes is taken
              // only with the upload credentials NEMAR's backend issues, never with AWS keys
              // from the environment.
              spinner.warn(
                `git-annex reported ${s3Result.filesCopied} file(s) copied to S3 (${remoteName}); object sizes at the remote were NOT checked`,
              );
              // Only a signed-in person gets here: the server named this dataset's place above.
              console.log(
                chalk.yellow(
                  "  The size check lists the remote only with upload credentials from NEMAR, and this push used AWS credentials from the environment because NEMAR's upload credentials could not be obtained (see above). Run 'nemar dataset push' again once that is resolved to have the sizes checked.",
                ),
              );
            }
          }
        }
      } else {
        console.log(chalk.dim("  No usable S3 remote configured; skipping data push."));
      }
    }

    if (s3PushFailed) {
      // Pushing git alone is offered only when this run changed nothing in the location log. After
      // a size check that stopped the push, or a copy that sent or recorded anything, the git-annex
      // branch records copies at the remote that no size check confirmed, and publishing it would
      // tell every clone that objects are there which nothing confirmed.
      const footer =
        sizeCheckStopLine(sizeCheckStopped, "'nemar dataset push'", pushLogChanged) ??
        (pushLogChanged
          ? "  Nothing was pushed to GitHub, and git must not be pushed on its own: this run changed what the git-annex branch records at the remote, and no size check confirmed it. Re-run 'nemar dataset push'; it copies only what the remote lacks."
          : "  Nothing was pushed to GitHub. Re-run 'nemar dataset push' (it copies only what the remote lacks), or push git alone with 'nemar dataset push --no-s3'.");
      console.log(chalk.yellow(footer));
      process.exit(1);
    }

    // Push git to GitHub (main + git-annex, which now records the S3 copies)
    spinner = ora("Pushing to GitHub...").start();
    const gitResult = await pushToGitHub(cwd, "origin", undefined, {
      expectedRemotes: pushExpected,
    });

    if (!gitResult.success) {
      const err = gitResult.error || "";
      if (PROTECTED_BRANCH_REJECTION.test(err)) {
        spinner.fail("Push rejected: branch protection is enabled");
        console.log();
        console.log("  Public datasets require changes via pull request.");
        printBranchProtectionSuggestions();
      } else if (err.includes("terminal prompts disabled")) {
        spinner.fail("Git push failed: authentication required");
        console.log();
        console.log("  Run 'nemar auth setup-ssh' to configure SSH authentication.");
      } else {
        spinner.fail("Git push failed");
        console.log(chalk.red(`  ${err}`));
      }
      process.exit(1);
    }

    // Main moved but the git-annex branch did not: the S3 copies are not recorded on GitHub, so
    // a clone of main cannot get this data. That is a failure whatever this run copied (and with
    // --no-s3), and it stops before any pull request is opened.
    if (gitResult.warning) {
      spinner.fail("Main branch pushed, but the git-annex branch was not");
      console.log(chalk.yellow(`  ${gitResult.warning}`));
      console.log(
        chalk.yellow(
          "  The S3 copies are not recorded on GitHub yet, so clones cannot get this data. Re-run 'nemar dataset push' (nothing is copied again; it pushes the git-annex branch). Do not push the git-annex branch by hand.",
        ),
      );
      process.exit(1);
    }
    spinner.succeed("Pushed to GitHub");

    // Create PR if --pr flag is set
    if (options.pr) {
      const branch = await getCurrentBranch(cwd);
      if (!branch) {
        console.log(chalk.red("  Could not determine current branch"));
        console.log(chalk.dim("  Ensure you are inside a valid git repository."));
        process.exit(1);
      }
      if (isTrunkBranch(branch)) {
        console.log(chalk.yellow("  Skipping PR: already on main branch"));
      } else {
        // Settled before the push. Asked for here only if the branch changed in between, so a
        // missing value can never fall back to a title or a body the CLI made up.
        const { title, description } = prText ?? (await settlePushPrText(options));
        spinner = ora("Creating pull request...").start();
        const prArgs = ["gh", "pr", "create", "--title", title, "--body", description];
        // One way out for every failure, so the text that was typed, which exists nowhere else, is
        // always shown beside the reason.
        const failWith = (...reason: string[]): never => {
          spinner.fail("Failed to create pull request");
          for (const line of reason) console.log(line);
          for (const line of describeUnopenedPullRequest(title, description)) {
            console.log(chalk.dim(line));
          }
          process.exit(1);
        };

        try {
          const proc = spawn({
            cmd: prArgs,
            cwd,
            env: process.env,
            stdout: "pipe",
            stderr: "pipe",
          });
          const prStdout = await new Response(proc.stdout).text();
          const prStderr = await new Response(proc.stderr).text();
          const prExit = await proc.exited;

          if (prExit !== 0) failWith(chalk.red(`  ${prStderr.trim() || prStdout.trim()}`));

          const prUrl = prStdout.trim();
          spinner.succeed("Pull request created");
          console.log(`  ${chalk.cyan(prUrl)}`);
        } catch (spawnError) {
          const msg = spawnError instanceof Error ? spawnError.message : String(spawnError);
          if (msg.includes("ENOENT") || msg.includes("not found")) {
            failWith(
              chalk.red("  'gh' CLI is not installed or not in PATH"),
              chalk.dim("  Install it: https://cli.github.com/"),
            );
          }
          failWith(chalk.red(`  ${msg}`));
        }
      }
    }
  });

// Drop command
datasetCommand
  .command("drop")
  .description("Free local copies of annexed files (keeps remote copies)")
  .argument("[files...]", "Specific files to drop (default: all)")
  .addHelpText(
    "after",
    `
Description:
  Remove local copies of annexed data files. Git-annex verifies that
  remote copies exist before dropping. Use 'nemar dataset get' to
  re-download later.

Examples:
  $ nemar dataset drop                   # Drop all local data
  $ nemar dataset drop sub-01/eeg/       # Drop specific directory
  $ nemar dataset drop *.edf             # Drop EDF files`,
  )
  .action(async (files) => {
    const cwd = process.cwd();

    if (!(await isGitAnnexDataset(cwd))) {
      console.log(chalk.red("Error: Not inside a git-annex dataset directory"));
      process.exit(1);
    }

    const paths = files.length > 0 ? files : undefined;
    const desc = paths ? `Dropping ${paths.length} path(s)...` : "Dropping all local data...";
    const spinner = ora(desc).start();

    const result = await dropFiles(cwd, paths);
    if (!result.success && result.dropped === 0) {
      spinner.fail("Drop failed");
      console.log(chalk.red(`  ${result.error}`));
      process.exit(1);
    }

    if (result.kept.length > 0) {
      spinner.warn(
        `Dropped ${result.dropped} file(s), ${result.kept.length} kept (no remote copy)`,
      );
      for (const f of result.kept.slice(0, 5)) {
        console.log(chalk.yellow(`  kept: ${f}`));
      }
      if (result.kept.length > 5) {
        console.log(chalk.yellow(`  ... and ${result.kept.length - 5} more`));
      }
      if (result.error) {
        console.log(chalk.dim(`  ${result.error}`));
      }
      process.exit(1);
    } else {
      spinner.succeed(`Dropped ${result.dropped} file(s)`);
    }
  });

// CI command
datasetCommand
  .command("ci")
  .description("Check BIDS validation CI status for the current dataset")
  .argument("[dataset-id]", "Dataset ID (auto-detected from git remote if omitted)")
  .addHelpText(
    "after",
    `
Description:
  Show the status of the BIDS validation CI workflow for a dataset.
  When run inside a cloned dataset, the dataset ID is auto-detected
  from the git remote URL.

Examples:
  $ nemar dataset ci              # Auto-detect from CWD
  $ nemar dataset ci nm000104     # Explicit dataset ID`,
  )
  .action(async (datasetId) => {
    requireAuth();

    // Resolve dataset ID
    let resolvedId = datasetId;
    if (!resolvedId) {
      const cwd = process.cwd();
      if (await isGitAnnexDataset(cwd)) {
        resolvedId = await getDatasetIdFromRemote(cwd);
      }
      if (!resolvedId) {
        console.log(chalk.red("Error: Could not detect dataset ID from current directory"));
        console.log(chalk.dim("Provide dataset ID explicitly: nemar dataset ci <id>"));
        process.exit(1);
      }
    }

    const spinner = ora(`Checking CI status for ${resolvedId}...`).start();

    try {
      const result = await getUserCiStatus(resolvedId);
      spinner.stop();

      console.log(chalk.bold(`CI Status: ${resolvedId}`));
      console.log();

      const { bids_validation } = result;
      if (!bids_validation.present) {
        console.log(`  BIDS Validation: ${chalk.dim("not configured")}`);
        console.log(chalk.dim(`  Ask an admin to run: nemar admin dataset ci add ${resolvedId}`));
      } else {
        const statusColor =
          bids_validation.status === "success"
            ? chalk.green
            : bids_validation.status === "failure"
              ? chalk.red
              : chalk.yellow;
        console.log(`  BIDS Validation: ${statusColor(bids_validation.status)}`);
        if (bids_validation.url) {
          console.log(`  Latest run: ${chalk.cyan(bids_validation.url)}`);
        }
      }
      console.log();
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to check CI status");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.dim(`  ${msg}`));
      }
      process.exit(1);
    }
  });

// Manifest command
datasetCommand
  .command("manifest")
  .description("View version manifests for a dataset")
  .argument("[version]", "Version to view (lists available if omitted)")
  .option("-d, --dataset <id>", "Dataset ID (auto-detected from git remote if omitted)")
  .option("--json", "Output raw JSON")
  .addHelpText(
    "after",
    `
Description:
  View version manifests that map file paths to S3 annex keys.
  Manifests are generated when a version DOI is published.

  When run inside a dataset directory, the dataset ID is auto-detected.

Examples:
  $ nemar dataset manifest                    # List available versions
  $ nemar dataset manifest v1.0.0             # View specific version
  $ nemar dataset manifest v1.0.0 --json      # Raw JSON output
  $ nemar dataset manifest -d nm000104        # Explicit dataset ID`,
  )
  .action(async (version, options) => {
    requireAuth();

    // Resolve dataset ID
    let datasetId = options.dataset;
    if (!datasetId) {
      const cwd = process.cwd();
      if (await isGitAnnexDataset(cwd)) {
        datasetId = await getDatasetIdFromRemote(cwd);
      }
      if (!datasetId) {
        console.log(chalk.red("Error: Could not detect dataset ID"));
        console.log(chalk.dim("Provide dataset ID: nemar dataset manifest -d <id>"));
        process.exit(1);
      }
    }

    const spinner = ora("Fetching manifest info...").start();

    try {
      if (!version) {
        // List available versions
        const result = await listManifestVersions(datasetId);
        spinner.stop();

        console.log(chalk.bold(`Manifests: ${datasetId}`));
        console.log();

        if (result.versions.length === 0) {
          console.log(chalk.dim("  No manifests available yet."));
          console.log(chalk.dim("  Manifests are generated when a version DOI is published."));
        } else {
          for (const v of result.versions) {
            console.log(`  ${chalk.cyan(v)}`);
          }
        }
        console.log();
      } else {
        // Get specific manifest
        const manifest = await getManifest(datasetId, version);
        spinner.stop();

        if (options.json) {
          await writeJson(manifest, 2);
        } else {
          console.log(chalk.bold(`Manifest: ${datasetId} ${manifest.version}`));
          if (manifest.doi) {
            console.log(`  DOI: ${chalk.cyan(manifest.doi)}`);
          }
          if (manifest.concept_doi) {
            console.log(`  Concept DOI: ${chalk.dim(manifest.concept_doi)}`);
          }
          console.log(`  Created: ${manifest.created}`);
          console.log();

          const fileEntries = Object.entries(manifest.files);
          const annexed = fileEntries.filter(([, f]) => !f.key.startsWith("git:"));
          const gitFiles = fileEntries.filter(([, f]) => f.key.startsWith("git:"));

          if (annexed.length > 0) {
            console.log(chalk.bold(`  Annexed files (${annexed.length}):`));
            for (const [path, file] of annexed) {
              const sizeStr = formatBytesCli(file.size);
              console.log(`    ${path} ${chalk.dim(`(${sizeStr})`)}`);
            }
          }

          if (gitFiles.length > 0) {
            console.log();
            console.log(chalk.bold(`  Metadata files (${gitFiles.length}):`));
            for (const [path, file] of gitFiles) {
              const sizeStr = formatBytesCli(file.size);
              console.log(`    ${path} ${chalk.dim(`(${sizeStr})`)}`);
            }
          }
          console.log();
        }
      }
    } catch (error) {
      if (error instanceof ApiError) {
        spinner.fail(error.message);
      } else {
        spinner.fail("Failed to fetch manifest");
        const msg = error instanceof Error ? error.message : String(error);
        console.log(chalk.dim(`  ${msg}`));
      }
      process.exit(1);
    }
  });

/**
 * The last anonymity verdict, as `nemar dataset status` shows it (#1409).
 *
 * The sweep's notification mail tells both audiences to run this command, so
 * this is what makes that instruction true. Served only to the owner and to an
 * admin; everyone else gets nulls from the API and sees nothing here.
 *
 * `unchecked` is printed on EVERY verdict, including `verified`. A reader of
 * "verified" is entitled to know what that word does not cover -- signal
 * headers always, sub-directory sidecars whenever there are any -- and a
 * verdict that hid its own scope would be the overstatement ADR 0067 forbids.
 */
function renderAnonymityVerdict(info: {
  anonymity_status?: string | null;
  anonymity_checked_at?: string | null;
  anonymity_findings?: string | null;
  anonymity_unchecked?: string | null;
}): void {
  if (!info.anonymity_status) return;
  const parseList = (raw: string | null | undefined): unknown[] => {
    if (!raw) return [];
    try {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };
  const findings = parseList(info.anonymity_findings);
  const unchecked = parseList(info.anonymity_unchecked).filter(
    (u): u is string => typeof u === "string",
  );
  const checked = info.anonymity_checked_at
    ? chalk.dim(` (checked ${new Date(info.anonymity_checked_at).toLocaleDateString()})`)
    : "";

  if (info.anonymity_status === "findings") {
    console.log(`  Blind check: ${chalk.red(`${findings.length} finding(s)`)}${checked}`);
    for (const finding of findings) {
      if (typeof finding !== "object" || finding === null) continue;
      const f = finding as { check?: unknown; file?: unknown; detail?: unknown };
      const where = typeof f.file === "string" ? ` ${chalk.dim(f.file)}` : "";
      console.log(`               - ${String(f.check ?? "unknown")}${where}`);
      if (typeof f.detail === "string") console.log(chalk.dim(`                 ${f.detail}`));
    }
  } else if (info.anonymity_status === "unverifiable") {
    console.log(`  Blind check: ${chalk.yellow("could not be completed")}${checked}`);
  } else {
    console.log(`  Blind check: ${chalk.green("no findings")}${checked}`);
  }

  if (unchecked.length > 0) {
    console.log(chalk.dim(`               Not checked: ${unchecked.join(", ")}`));
  }
}

// ============================================================================
// License lineage (`nemar dataset license-check <path>`; epic #2182 card D1, ADR 0139)
// ============================================================================

/**
 * The registry origins, overridable by environment for the CLI spawn test only
 * (test/license-check-spawn.test.ts serves recorded responses from a local stand-in).
 */
function licenseCheckBases(): RegistryBases {
  const env = process.env;
  return {
    datacite: env.NEMAR_LICENSE_DATACITE_URL || DEFAULT_BASES.datacite,
    crossref: env.NEMAR_LICENSE_CROSSREF_URL || DEFAULT_BASES.crossref,
    openalex: env.NEMAR_LICENSE_OPENALEX_URL || DEFAULT_BASES.openalex,
    openneuro: env.NEMAR_LICENSE_OPENNEURO_URL || DEFAULT_BASES.openneuro,
    physionet: env.NEMAR_LICENSE_PHYSIONET_URL || DEFAULT_BASES.physionet,
    osf: env.NEMAR_LICENSE_OSF_URL || DEFAULT_BASES.osf,
    figshare: env.NEMAR_LICENSE_FIGSHARE_URL || DEFAULT_BASES.figshare,
    zenodo: env.NEMAR_LICENSE_ZENODO_URL || DEFAULT_BASES.zenodo,
    kaggle: env.NEMAR_LICENSE_KAGGLE_URL || DEFAULT_BASES.kaggle,
    dataverse: env.NEMAR_LICENSE_DATAVERSE_URL || DEFAULT_BASES.dataverse,
    rda: env.NEMAR_LICENSE_RDA_URL || DEFAULT_BASES.rda,
    github: env.NEMAR_LICENSE_GITHUB_URL || DEFAULT_BASES.github,
    osfFiles: env.NEMAR_LICENSE_OSF_FILES_URL || DEFAULT_BASES.osfFiles,
  };
}

/** The lineage inputs of a local dataset copy: everything but the attestation, which is on the server. */
function localLineageInputs(root: string): LineageInputs {
  // Every read can throw (a permission error, a directory where a file should be); the caller
  // turns that into one line and exit 1.
  const read = (name: string): string | null => {
    const p = join(root, name);
    return existsSync(p) ? readFileSync(p, "utf-8") : null;
  };
  let readme: string | null = null;
  for (const name of README_CANDIDATES) {
    readme = read(name);
    if (readme !== null) break;
  }
  return {
    datasetDescription: read("dataset_description.json"),
    nemarMetadata: read(".nemar/metadata.json"),
    attestationUpstreamSource: null,
    readme,
  };
}

/**
 * How a depositor reproduces the review's identification of LICENSE (ADR 0142): the commands,
 * printed and never run, with the hashed requirements file at this CLI's release tag. Nothing is
 * bundled. No LICENSE at the root: nothing to scan, so no commands.
 */
function licenseMatcherOf(root: string): {
  version: typeof LICENSE_MATCHER_VERSION;
  requirements: string;
  license_file: string | null;
  commands: string[];
} {
  const licensePath = join(root, "LICENSE");
  const present = existsSync(licensePath);
  return {
    version: LICENSE_MATCHER_VERSION,
    requirements: scancodeRequirementsUrl(cliVersion),
    license_file: present ? licensePath : null,
    commands: present ? reproduceCommands(licensePath, cliVersion) : [],
  };
}

function licenseMatcherLines(m: ReturnType<typeof licenseMatcherOf>): string[] {
  if (m.license_file === null) return ["", "License file: no LICENSE at the dataset root"];
  return [
    "",
    `License file: ${m.license_file}`,
    `  NEMAR's review identifies it with ScanCode (${m.version}). To run the same scan:`,
    ...m.commands.map((c) => `    ${c}`),
  ];
}

/** Print one line on stderr and exit 1: the check could not read its inputs. */
function licenseCheckFail(message: string): never {
  console.error(chalk.red(message));
  // The message is the whole report; no "run again with --debug" footer.
  markReportedExit();
  process.exit(1);
}

datasetCommand
  .command("license-check")
  .description("Check the dataset's license against its upstream sources' licenses")
  .argument("<path>", "Path to the local dataset")
  .option("--json", "Print the result as one JSON document")
  .addHelpText(
    "after",
    `
Description:
  Recomputes the upstream license lineage with the same resolver NEMAR's
  review uses. The sources are read from dataset_description.json
  (SourceDatasets), .nemar/metadata.json (IsDerivedFrom and IsIdenticalTo),
  and data-repository DOIs and OpenNeuro, Zenodo or PhysioNet URLs in the
  README. Each source's license is read from DataCite, Crossref or OpenAlex
  (OpenNeuro's or PhysioNet's own record where the registries hold none).
  The deposit attestation is read only by the server's check.

  It also prints the commands that scan the dataset's LICENSE with the
  license matcher NEMAR's review uses (ScanCode, pinned), and runs none
  of them.

Exit codes:
  0  compatible, compatible_attribution or compatible_nc
  1  the path could not be read
  2  any other outcome (it needs an action; see the remedy)

Examples:
  $ nemar dataset license-check ./my-dataset
  $ nemar dataset license-check ./my-dataset --json`,
  )
  .action(async (path: string, options: { json?: boolean }) => {
    const root = resolve(path);
    // Each step records a failure message; the exit happens outside every `try`, so an exit can
    // never be caught and reported as a read error.
    let failure: string | null = null;
    let inputs: LineageInputs | null = null;
    try {
      if (!statSync(root).isDirectory()) failure = `Not a directory: ${path}`;
      else if (!existsSync(join(root, "dataset_description.json"))) {
        failure = `No dataset_description.json in ${path}`;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      failure =
        code === "ENOENT"
          ? `Path not found: ${path}`
          : `Could not read ${path} (${code ?? "error"})`;
    }
    if (failure === null) {
      try {
        inputs = localLineageInputs(root);
      } catch (error) {
        failure = `Could not read ${path} (${(error as NodeJS.ErrnoException).code ?? "error"})`;
      }
    }
    if (failure !== null || inputs === null) licenseCheckFail(failure ?? `Could not read ${path}`);
    // A file that is there but cannot be parsed is not a lineage: name it and stop.
    const { states } = readLineageInputs(inputs);
    if (states.dataset_description === "unparseable") {
      licenseCheckFail(SOURCE_STATUS_COPY.description_unreadable.statement);
    }
    if (states.nemar_metadata === "unparseable") {
      licenseCheckFail(SOURCE_STATUS_COPY.metadata_unreadable.statement);
    }
    const result = await resolveLicenseLineage(inputs, { bases: licenseCheckBases() });
    const matcher = licenseMatcherOf(root);
    if (options.json) await writeJson({ ...result, license_matcher: matcher }, 2);
    else
      for (const line of [...lineageLines(result), ...licenseMatcherLines(matcher)])
        console.log(line);
    // Exit 2 is the outcome, the command's answer: no bug-report prompt (ADR 0142 decision 3).
    markReportedExit();
    process.exit(lineageExitCode(result.outcome));
  });
