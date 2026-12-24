/**
 * Pins the runtime export surface of lib/git-annex/* across the #902/#908
 * split (git-annex.ts was decomposed into lib/git-annex/* concern modules
 * and deleted; importers point directly at the concern modules -- no barrel).
 *
 * Why runtime keys: test/ is not typechecked, so an export dropped during a
 * move would otherwise only surface as a distant import failure. This test
 * fails loudly and names the missing/extra symbol instead.
 *
 * Two layers of pinning:
 * - Per-module maps pin PLACEMENT (a symbol silently migrating between
 *   modules breaks importers at runtime even when the union is intact).
 * - The union of all modules minus INTERNAL_WIRING must equal the pre-split
 *   monolith surface (MONOLITH_EXPORTS below, captured at #908 commit 1 and
 *   updated by the declared removals in commits 2-3: the formatBytes
 *   pass-through re-export and the deprecated createDataladDataset/
 *   isDataladDataset aliases), plus the declared addition of
 *   batchSetKeysAbsent in #1396, the counterpart that withdraws a presence
 *   claim the bucket cannot back, and of preflightBucketAnnexUuid,
 *   fetchOriginAnnexBranch and annexUuidPreflightAction in #1909, the #1320
 *   check prepare runs before configuring nemar-s3 and the Step 4b it reads,
 *   and of listDatasetInvitations in #2196, a person's own pending dataset
 *   invitations on GitHub and the means to accept one
 *   (`nemar dataset invitations`).
 *
 * INTERNAL_WIRING lists symbols exported ONLY so sibling git-annex/* modules
 * can import them (declared in #908): not part of the CLI-facing surface.
 *
 * Type-only exports (S3RemoteConfig, PrerequisitesResult, LocalDatasetInfo,
 * ...) do not appear as runtime keys; those are covered by `bun run
 * typecheck`.
 *
 * If this test fails after an intentional API change, update the lists in
 * the same commit and say so in the commit message.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const MODULE_EXPORTS: Record<string, string[]> = {
  "run-command": [
    "INACTIVITY_WARNING_AFTER_MS",
    "credentialValues",
    "redactCredentials",
    "runCommand",
  ],
  prereq: [
    "checkDownloadPrerequisites",
    "checkGitAnnexInstalled",
    "checkGitHubSSH",
    "checkPrerequisites",
    "isVersionCompatible",
  ],
  init: [
    "ADD_CHUNK_MAX_BYTES",
    "ADD_CHUNK_MAX_PATHS",
    "ANNEX_CLONE_DESCRIPTION",
    "ANNEX_DEPOSIT_DESCRIPTION",
    "ANNEX_UPSTREAM_DESCRIPTION",
    "chunkAddTargets",
    "configureLargefiles",
    "ensureGitAnnexInitialized",
    "gitAnnexAdd",
    "initDataset",
    "isDefaultAnnexDescription",
    "isGitAnnexDataset",
    "parseAddFailures",
    "parseAddOutput",
    "replaceDefaultAnnexDescription",
    "unstageTrackedPaths",
  ],
  policy: [
    "ANNEX_DATA_EXTENSIONS",
    "ANNEX_DATA_GLOBS",
    "ANNEX_SIZE_THRESHOLD_BYTES",
    "NEVER_ANNEX_GLOBS",
    "buildLargefilesExpression",
    "describeAnnexSizeThreshold",
    "isCaseVariantData",
    "isCurrentLargefilesExpression",
    "isNeverAnnexedMetadata",
    "shouldAnnex",
  ],
  "s3-remote": [
    "ANNEX_REMOTE_EXISTS_RE",
    "DEFAULT_S3_PARTSIZE",
    "NEMAR_S3_REMOTE_NAME",
    "TEST_S3_ENDPOINT_ENV",
    "annexRemoteExists",
    "annexUuidPreflightAction",
    "awsCredentialEnv",
    "bucketBaseUrl",
    "bucketMarkerUrls",
    "buildS3RemoteArgs",
    "clearAnnexCredentials",
    "configureS3Remote",
    "configureS3RemoteArgs",
    "enableS3Remote",
    "fetchOriginAnnexBranch",
    "getAnnexS3Remotes",
    "initOrEnableSpecialRemote",
    "loopbackTestEndpoint",
    "markInheritedOpenNeuroRemotesIgnored",
    "preflightBucketAnnexUuid",
    "readBucketAnnexUuid",
    "selectAnnexS3Remote",
    "signedGet",
    "toS3Credentials",
    "uuidsNamedInRemoteLog",
    "xmlText",
  ],
  "remote-verify": [
    "beforeEnablingRemote",
    "bucketPublicUrls",
    "checkRecordedRemote",
    "defaultExpectedRemotes",
    "disableSpecialRemote",
    "expectedForCopy",
    "expectedFromS3Config",
    "expectedNemarS3Remote",
    "expectedOpenNeuroPublicRemote",
    "expectedS3Remote",
    "listedPlaceProblem",
    "placeProblemAfterFetch",
    "remoteLogFields",
    "s3Endpoint",
    "s3RemoteFields",
    "unverifiedSpecialRemotes",
    "verifyExpectedRemotes",
    "vouchForExpectedRemotes",
    "wayForward",
  ],
  github: [
    "acceptGitHubInvitation",
    "configureGitHubRemote",
    "getGitHubToken",
    "githubTokenCredentialHelper",
    "listDatasetInvitations",
    "resolveGitHubCloneAuth",
    "verifyGitHubAuth",
  ],
  "clone-push": [
    "INTERRUPT_SIGNALS",
    "PROTECTED_BRANCH_REJECTION",
    "clearStaleAssumeUnchanged",
    "clearStaleFlags",
    "cloneDataset",
    "commitRevert",
    "compareRecordedStat",
    "createRevertBranch",
    "describeChangedSinceTracked",
    "describeIntegrationFailure",
    "describeStaleFlagFailure",
    "integrateRemoteIntoAdjustedBranch",
    "isNonFastForwardPush",
    "pushAnnexBranchToGitHub",
    "pushBranch",
    "pushToGitHub",
    "saveDataset",
    "setAssumeUnchanged",
    "sleepSync",
    "stopChildren",
    "writeStderrSync",
  ],
  "index-prime": [
    "FILTER_PROCESS_KEY",
    "FILTER_PROCESS_MARKER",
    "PRIME_MIN_FILE_BYTES",
    "primeIndexStat",
    "restoreSuspendedFilterProcess",
  ],
  transfer: [
    "COPY_CHUNK_MAX_CONTENT_BYTES",
    "MAX_UNAVAILABLE_SAMPLE",
    "batchSetKeysAbsent",
    "batchSetKeysPresent",
    "chunkPathsByContentBytes",
    "classifyGetOutcome",
    "collectFileManifest",
    "copyPathsToAnnexRemote",
    "copyToAnnexRemote",
    "countPendingDownload",
    "dropFiles",
    "dropUnusedAnnexObjects",
    "extractCopyError",
    "extractCopyJsonError",
    "extractWhereisKeyUrl",
    "getAnnexKeysForPaths",
    "getAnnexWhereisAll",
    "getDatasetData",
    "getKeyHashDir",
    "getKeyHashDirs",
    "getRemoteUuid",
    "listAnnexedKeys",
    "parseCopyJson",
    "parsePathKeys",
    "setKeyPresent",
  ],
  "repo-state": [
    "detectImportMarker",
    "ensureLocalMainBranch",
    "getCurrentBranch",
    "getDatasetIdFromRemote",
    "getLocalDatasetInfo",
    "getVersionCommit",
    "gitFetchOrigin",
    "gitMergeFastForward",
    "isWorkingTreeDirty",
    "listDatasetVersions",
    "readLocalDatasetVersion",
    "readRemoteHeadDatasetVersion",
    "resolveUpstreamRef",
    "switchBranch",
  ],
};

/**
 * Exported only for sibling git-annex/* modules or for unit testing; never part
 * of the CLI-facing surface, so excluded from the MONOLITH_EXPORTS union check.
 * - getGitHubToken: imported by clone-push.ts.
 * - buildS3RemoteArgs / DEFAULT_S3_PARTSIZE / extractCopyError: exported for
 *   #886 unit tests (partsize + copy-error surfacing); internal otherwise.
 * - classifyGetOutcome / MAX_UNAVAILABLE_SAMPLE: exported for #1038 unit tests
 *   (partial-retrieval classification); internal otherwise.
 * - chunkAddTargets / ADD_CHUNK_MAX_PATHS / ADD_CHUNK_MAX_BYTES: exported for
 *   #884 unit tests (argv chunking of targeted adds); internal otherwise.
 * - isVersionCompatible: exported for epic #1225 phase 6 unit tests (the
 *   git-annex version comparator, since checkGitAnnexInstalled() shells out
 *   to the git-annex binary and can't be driven end-to-end offline);
 *   internal otherwise.
 */
const INTERNAL_WIRING = [
  "getGitHubToken",
  "buildS3RemoteArgs",
  "DEFAULT_S3_PARTSIZE",
  "extractCopyError",
  "classifyGetOutcome",
  "MAX_UNAVAILABLE_SAMPLE",
  "chunkAddTargets",
  "ADD_CHUNK_MAX_PATHS",
  "ADD_CHUNK_MAX_BYTES",
  // Parses per-file errors from the list-form git-annex batch add.
  "parseAddFailures",
  // Parses success paths and per-file failures from the batch-add JSON stream.
  "parseAddOutput",
  "isVersionCompatible",
  // Moved from import-normalize.ts so the upload can share it without importing the
  // import pipeline; consumed by sibling modules only.
  "unstageTrackedPaths",
  // The #1320 preflight's remote.log reader, exported for its unit test (#1909).
  "uuidsNamedInRemoteLog",
  // Non-identifying annex repository descriptions (#1399).
  "ANNEX_CLONE_DESCRIPTION",
  "ANNEX_DEPOSIT_DESCRIPTION",
  "ANNEX_UPSTREAM_DESCRIPTION",
  "isDefaultAnnexDescription",
  "replaceDefaultAnnexDescription",
  // Annex-only guarded push used after S3 copy has advanced git-annex.
  "pushAnnexBranchToGitHub",
  // #2140: the adjusted-branch integration used by pushToGitHub's
  // retry and by the upload before validation (upload/integrate-remote.ts), and its message.
  "integrateRemoteIntoAdjustedBranch",
  "describeIntegrationFailure",
  // #3102: the protected-branch rejection pattern, declared beside pushToGitHub and shared by
  // dataset push and the re-pull push (src/lib/repull/execute/push.ts); postdates the split.
  "PROTECTED_BRANCH_REJECTION",
  // policy.ts postdates the split (#1158). Its surface is consumed by sibling
  // git-annex modules and by import-openneuro, never by the CLI directly, so
  // none of it belongs to the pre-split monolith surface below.
  "ANNEX_DATA_EXTENSIONS",
  "ANNEX_DATA_GLOBS",
  "ANNEX_SIZE_THRESHOLD_BYTES",
  "NEVER_ANNEX_GLOBS",
  "buildLargefilesExpression",
  "describeAnnexSizeThreshold",
  "isCaseVariantData",
  "isCurrentLargefilesExpression",
  "isNeverAnnexedMetadata",
  "shouldAnnex",
  // Also post-split (#1159): the path-scoped copy and the path->key map exist for
  // import-normalize.ts, which moves files upstream left in git into the annex.
  // Consumed there, never by the CLI.
  "copyPathsToAnnexRemote",
  "getAnnexKeysForPaths",
  "listAnnexedKeys",
  // The NUL-separated key and path pairs, shared by every key listing (#3116).
  "parsePathKeys",
  // The content-byte bound of copyPathsToAnnexRemote's chunks under a refreshing credential
  // source (#3069), pure and exported for its unit test.
  "COPY_CHUNK_MAX_CONTENT_BYTES",
  "chunkPathsByContentBytes",
  // The upload S3 step's JSON copy accounting, the credential redaction of what it
  // prints, and its save-step helper: unit tested, consumed by sibling modules only.
  "parseCopyJson",
  "extractCopyJsonError",
  "setAssumeUnchanged",
  // The credential redaction of what a subprocess prints, shared by the verbose log and
  // the copy errors: unit tested, consumed by sibling modules only.
  "credentialValues",
  "redactCredentials",
  // The focused runCommand test pins the production inactivity threshold.
  "INACTIVITY_WARNING_AFTER_MS",
  // The stat guard, the stale-flag clear and the failure text of saveDataset's skip:
  // unit tested, consumed by saveDataset itself and the tests.
  "clearStaleAssumeUnchanged",
  "clearStaleFlags",
  "compareRecordedStat",
  "describeChangedSinceTracked",
  "describeStaleFlagFailure",
  // saveDataset's signal list and signal-handler helpers (stderr writer, pause, stop the
  // CLI's children), shared with index-prime.ts so both windows handle a signal the same
  // way (#1704).
  "INTERRUPT_SIGNALS",
  "sleepSync",
  "stopChildren",
  "writeStderrSync",
  // index-prime.ts postdates the split (#1704, ADR 0100): the tracking step's index
  // priming and the restore at the start of the upload steps, consumed by the upload
  // modules and the tests, never by the CLI directly.
  "FILTER_PROCESS_KEY",
  "FILTER_PROCESS_MARKER",
  "PRIME_MIN_FILE_BYTES",
  "primeIndexStat",
  "restoreSuspendedFilterProcess",
  // remote-verify.ts postdates the split (#2675): vouching for the special remotes git-annex
  // 10.20261113 and later leaves unverified, run by pushToGitHub and by the import and exemplar
  // paths that enable a remote, and the S3 marker read it shares with the #1320 preflight.
  // Consumed by those modules and the tests, never by the CLI directly.
  "checkRecordedRemote",
  "disableSpecialRemote",
  "expectedS3Remote",
  "remoteLogFields",
  "s3RemoteFields",
  "unverifiedSpecialRemotes",
  "verifyExpectedRemotes",
  "vouchForExpectedRemotes",
  "expectedForCopy",
  "expectedFromS3Config",
  // Whether a remote's recorded bucket and prefix are the place a size-check listing reads
  // (#1934), asked by the upload and the push before the location log is reconciled.
  "listedPlaceProblem",
  // The same question, asked again once origin's git-annex branch was fetched (#3321).
  "placeProblemAfterFetch",
  // What a clone from before its dataset was published does first (#3322); `enableS3Remote` asks it.
  "beforeEnablingRemote",
  "wayForward",
  "configureS3RemoteArgs",
  "bucketPublicUrls",
  "s3Endpoint",
  "defaultExpectedRemotes",
  "expectedNemarS3Remote",
  "expectedOpenNeuroPublicRemote",
  "readBucketAnnexUuid",
  // The marker read's key and URLs (PR #2697), pure and exported for its unit test.
  "bucketMarkerUrls",
  // The signed, bounded, never-redirected read and its helpers, shared with the size check's
  // listing of a dataset's prefix (#1934, src/lib/upload/remote-inventory.ts). Consumed by that
  // module, never by the CLI directly.
  "bucketBaseUrl",
  "signedGet",
  "xmlText",
  // The rule that a test endpoint for a remote a command sets up must name a loopback host, and
  // the variable it reads; postdates the split, so outside the monolith surface below.
  "TEST_S3_ENDPOINT_ENV",
  "loopbackTestEndpoint",
];

/**
 * The git-annex.ts monolith's runtime surface: captured at #908 commit 1,
 * minus the declared removals from commits 2-3 (formatBytes pass-through,
 * createDataladDataset/isDataladDataset aliases) and the dead exports removed
 * in #921 (checkAWSCredentials, getDatasetStats).
 */
const MONOLITH_EXPORTS = [
  "ANNEX_REMOTE_EXISTS_RE",
  "NEMAR_S3_REMOTE_NAME",
  "acceptGitHubInvitation",
  "annexRemoteExists",
  "annexUuidPreflightAction",
  "awsCredentialEnv",
  "batchSetKeysAbsent",
  "batchSetKeysPresent",
  "checkDownloadPrerequisites",
  "checkGitAnnexInstalled",
  "checkGitHubSSH",
  "checkPrerequisites",
  "clearAnnexCredentials",
  "cloneDataset",
  "collectFileManifest",
  "commitRevert",
  "configureGitHubRemote",
  "configureLargefiles",
  "configureS3Remote",
  "copyToAnnexRemote",
  "countPendingDownload",
  "createRevertBranch",
  "detectImportMarker",
  "dropFiles",
  "dropUnusedAnnexObjects",
  "enableS3Remote",
  "ensureGitAnnexInitialized",
  "ensureLocalMainBranch",
  "extractWhereisKeyUrl",
  "fetchOriginAnnexBranch",
  "getAnnexS3Remotes",
  "getAnnexWhereisAll",
  "getCurrentBranch",
  "getDatasetData",
  "getDatasetIdFromRemote",
  "getKeyHashDir",
  "getKeyHashDirs",
  "getLocalDatasetInfo",
  "getRemoteUuid",
  "getVersionCommit",
  "gitAnnexAdd",
  "gitFetchOrigin",
  "gitMergeFastForward",
  "githubTokenCredentialHelper",
  "initDataset",
  "initOrEnableSpecialRemote",
  "isGitAnnexDataset",
  "isNonFastForwardPush",
  "isWorkingTreeDirty",
  "listDatasetInvitations",
  "listDatasetVersions",
  "markInheritedOpenNeuroRemotesIgnored",
  "preflightBucketAnnexUuid",
  "pushBranch",
  "pushToGitHub",
  "readLocalDatasetVersion",
  "readRemoteHeadDatasetVersion",
  "resolveGitHubCloneAuth",
  "resolveUpstreamRef",
  "runCommand",
  "saveDataset",
  "selectAnnexS3Remote",
  "setKeyPresent",
  "switchBranch",
  "toS3Credentials",
  "verifyGitHubAuth",
];

describe("lib/git-annex export surface", () => {
  for (const [mod, expected] of Object.entries(MODULE_EXPORTS)) {
    test(`git-annex/${mod} runtime exports match the pin exactly`, async () => {
      const m = await import(`../src/lib/git-annex/${mod}.ts`);
      expect(Object.keys(m).sort()).toEqual(expected);
    });
  }

  test("union of module exports equals the monolith surface", () => {
    const union = new Set(Object.values(MODULE_EXPORTS).flat());
    for (const w of INTERNAL_WIRING) union.delete(w);
    expect([...union].sort()).toEqual(MONOLITH_EXPORTS);
  });

  test("every file in lib/git-annex/ has a pin entry (no orphan modules)", () => {
    const files = readdirSync(join(import.meta.dir, "../src/lib/git-annex"))
      .filter((f) => f.endsWith(".ts"))
      .map((f) => f.replace(/\.ts$/, ""))
      .sort();
    expect(files).toEqual(Object.keys(MODULE_EXPORTS).sort());
  });
});
