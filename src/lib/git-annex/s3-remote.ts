/**
 * git-annex service: S3 special-remote configuration and credentials.
 *
 * Split from lib/git-annex.ts by concern (#908, epic #902); bodies moved
 * verbatim.
 */

import { basename, join } from "node:path";
import { AwsClient } from "aws4fetch";
import { uuidsNamedInRemoteLog } from "../../../shared/annex-remote-log.js";
import { shellQuote } from "../../../shared/license-file.js";
import { isStagedObjectsPrefix } from "../../../shared/storage-location.js";
import { runCommand } from "./run-command.js";

/**
 * S3 remote configuration
 */
export interface S3RemoteConfig {
  name: string;
  bucket: string;
  prefix: string;
  region: string;
  publicUrl?: string;
  /** git-annex S3 multipart chunk size (e.g. "1GiB"). Without it git-annex does
   *  a single-part PUT per object, which S3 caps at 5 GB — so any data file over
   *  5 GB (common for raw iEEG/EEG) fails with 400 EntityTooLarge (#886).
   *  Defaults to DEFAULT_S3_PARTSIZE when unset. */
  partsize?: string;
  /**
   * TEST ONLY: the URL of a local S3 stand-in the remote is pointed at (`host`, `port`,
   * `protocol`, `requeststyle=path`). Where dataset content goes is decided by the code, not by a
   * variable a user's or CI's shell may carry (`AWS_ENDPOINT_URL_S3` is ignored here, #2675): a
   * production caller sets this only from {@link loopbackTestEndpoint}, which honors
   * `NEMAR_TEST_S3_ENDPOINT` when it names a loopback host and ignores it otherwise. Every other
   * reader of that variable (the vouching rule's `s3Endpoint`, `readBucketAnnexUuid` and the size
   * check's listing) takes it through the same function, so neither content nor a signed request
   * goes anywhere but Amazon or a stand-in on this machine.
   */
  testEndpoint?: string;
}

/**
 * S3 credentials for git-annex operations.
 * Supports both long-lived IAM credentials and temporary STS credentials.
 */
export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * Map API credential response to S3Credentials for git-annex operations.
 */
export function toS3Credentials(creds: {
  access_key_id: string;
  secret_access_key: string;
  session_token: string;
}): S3Credentials {
  return {
    accessKeyId: creds.access_key_id,
    secretAccessKey: creds.secret_access_key,
    sessionToken: creds.session_token,
  };
}

/**
 * Filter informational git-annex messages from stderr.
 * These warnings are harmless side effects, not actual errors.
 */
function filterAnnexInfoMessages(stderr: string): string {
  // Known safe patterns: git-annex progress/bookkeeping messages
  const safePatterns = [
    /^\(merging .* into .*\.\.\.\)$/,
    /^\(recording state in git\.\.\.\)$/,
    /^\(scanning for /,
    /^\(checking /,
  ];
  return stderr
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      // "Remote origin not usable by git-annex; setting annex-ignore"
      if (trimmed.includes("setting annex-ignore")) return false;
      if (safePatterns.some((p) => p.test(trimmed))) return false;
      return true;
    })
    .join("\n")
    .trim();
}

/**
 * Default git-annex S3 multipart chunk size. 1 GiB keeps each part well under
 * S3's 5 GB single-PUT / part cap while staying under the 10,000-part limit for
 * multi-TB objects (1 GiB * 10,000 = ~10 TiB headroom). Enables multipart PUT so
 * files over 5 GB upload instead of failing with EntityTooLarge (#886).
 */
export const DEFAULT_S3_PARTSIZE = "1GiB";

/**
 * Build git-annex S3 special remote key=value config arguments,
 * shared by initremote and enableremote. Normalizes the prefix to
 * always end with exactly one slash. Conditionally includes publicurl.
 * Always sets partsize so large objects use multipart PUT (#886).
 * Exported for unit testing; not part of the CLI-facing surface.
 */
export function buildS3RemoteArgs(config: S3RemoteConfig): string[] {
  const params = [
    "type=S3",
    "encryption=none",
    `bucket=${config.bucket}`,
    `fileprefix=${config.prefix.replace(/\/$/, "")}/`,
    `datacenter=${config.region}`,
    "signature=v4",
    "autoenable=true",
    "protocol=https",
    `partsize=${config.partsize ?? DEFAULT_S3_PARTSIZE}`,
  ];
  if (config.publicUrl) {
    params.push(`publicurl=${config.publicUrl}`);
  }
  return params;
}

/** The variable that names a local S3 stand-in for a test. */
export const TEST_S3_ENDPOINT_ENV = "NEMAR_TEST_S3_ENDPOINT";

/** The hosts a test endpoint may name: this machine, and nothing that only starts like it. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

let warnedTestEndpoint = false;

/** `console.warn`, once per process: every reader asks, and one warning says it all. */
function warnOnce(line: string): void {
  if (warnedTestEndpoint) return;
  warnedTestEndpoint = true;
  console.warn(line);
}

/**
 * The test endpoint, the one way the CLI reads `NEMAR_TEST_S3_ENDPOINT`: for a remote a command
 * sets up, for what NEMAR vouches for, for the marker read and for the size check's listing. The
 * value is honored only when it parses as an http or https URL with no user name or password and a
 * loopback host (`127.0.0.1`, `localhost`, `[::1]`), and returned as that URL's origin. Unset gives
 * undefined, as in every real run. Any other value is ignored with a warning that names the
 * variable, never its value, at most once per process (a caller's own `warn` hears every one), so
 * a stray variable cannot send content or a signed request, or record a host in the git-annex
 * branch every clone reads, anywhere but this machine.
 */
export function loopbackTestEndpoint(
  raw: string | undefined = process.env[TEST_S3_ENDPOINT_ENV],
  warn: (line: string) => void = warnOnce,
): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (
    url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    LOOPBACK_HOSTS.has(url.hostname)
  ) {
    return url.origin;
  }
  warn(
    `Warning: ${TEST_S3_ENDPOINT_ENV} is set but does not name a loopback http(s) endpoint; it is ignored.`,
  );
  return undefined;
}

/**
 * The parameters `configureS3Remote` passes: `buildS3RemoteArgs`, unchanged, unless a test names a
 * stand-in in `config.testEndpoint`. Nothing here reads the environment. Pure.
 */
export function configureS3RemoteArgs(config: S3RemoteConfig): string[] {
  const args = buildS3RemoteArgs(config);
  if (!config.testEndpoint) return args;
  const url = new URL(config.testEndpoint);
  const protocol = url.protocol.replace(/:$/, "");
  return [
    ...args.filter((a) => !a.startsWith("protocol=")),
    `protocol=${protocol}`,
    `host=${url.hostname}`,
    `port=${url.port || (protocol === "https" ? "443" : "80")}`,
    "requeststyle=path",
  ];
}

/**
 * Match git-annex's wording when initremote is called for an already-registered
 * special-remote name. Anchored to the exact phrase so unrelated stderr (S3
 * bucket-conflict messages, key-collision warnings, etc.) cannot trigger the
 * enableremote fallback in `initOrEnableSpecialRemote`.
 */
export const ANNEX_REMOTE_EXISTS_RE = /There is already a special remote named "[^"]+"/;

/**
 * Check whether a named special remote is registered in this git-annex repo.
 *
 * Probes with `git annex info <name> --json` and accepts the result only when
 * git-annex echoes back the same name in the `remote` field. `git annex info`
 * also accepts files, keys, treeish refs, UUIDs, and the `here` alias; the
 * `remote === name` constraint rejects all of those even if a working-tree
 * collision happens to give the same name. Returns false on any error.
 */
export async function annexRemoteExists(path: string, name: string): Promise<boolean> {
  const { stdout, exitCode } = await runCommand(["git", "annex", "info", name, "--json"], {
    cwd: path,
  });
  if (exitCode !== 0) return false;
  try {
    const info = JSON.parse(stdout);
    return (
      info?.success === true &&
      typeof info.uuid === "string" &&
      info.uuid.length > 0 &&
      info.remote === name
    );
  } catch {
    return false;
  }
}

/**
 * Run `git annex enableremote NAME PARAMS...` and surface a useful error.
 */
async function enableSpecialRemoteWithParams(
  path: string,
  name: string,
  params: string[],
  env: Record<string, string>,
): Promise<{ success: boolean; error?: string }> {
  const result = await runCommand(["git", "annex", "enableremote", name, ...params], {
    cwd: path,
    env,
  });
  if (result.exitCode !== 0) {
    const realStderr = filterAnnexInfoMessages(result.stderr);
    return {
      success: false,
      error:
        realStderr || result.stderr.trim() || `enableremote exited with code ${result.exitCode}`,
    };
  }
  return { success: true };
}

/**
 * Init a special remote, falling back to enableremote when the remote is
 * already registered (resume from a prior failed run). The fallback fires
 * pre-emptively via `annexRemoteExists`, and post-hoc when initremote stderr
 * matches `ANNEX_REMOTE_EXISTS_RE`. Any other initremote failure surfaces the
 * raw stderr so callers can see the underlying error (S3 access denied,
 * bucket region mismatch, etc.).
 */
export async function initOrEnableSpecialRemote(
  path: string,
  name: string,
  params: string[],
  env: Record<string, string>,
  warn = console.warn,
  options?: { adoptUuid?: string },
): Promise<{ success: boolean; error?: string }> {
  if (await annexRemoteExists(path, name)) {
    return enableSpecialRemoteWithParams(path, name, params, env);
  }

  const initParams = options?.adoptUuid ? [...params, `uuid=${options.adoptUuid}`] : params;
  const { stderr, exitCode } = await runCommand(
    ["git", "annex", "initremote", name, ...initParams],
    { cwd: path, env },
  );

  if (exitCode !== 0) {
    if (ANNEX_REMOTE_EXISTS_RE.test(stderr)) {
      return enableSpecialRemoteWithParams(path, name, params, env);
    }
    const realStderr = filterAnnexInfoMessages(stderr);
    return {
      success: false,
      error: realStderr || stderr.trim() || `initremote exited with code ${exitCode}`,
    };
  }

  const residual = filterAnnexInfoMessages(stderr);
  if (residual) {
    warn(`  Warning during special remote setup: ${residual}`);
  }
  return { success: true };
}

/**
 * Configure an S3 special remote, idempotently. Resumes a prior partial
 * upload by re-enabling instead of re-creating. The remote is configured
 * with publicurl for credential-free downloads and autoenable=true so clones
 * automatically enable it.
 */
/**
 * Build the AWS credential env subset for a git-annex S3 invocation, or
 * undefined when no credentials are supplied (anonymous access). Only the
 * credential keys are returned — `runCommand` already merges `process.env`, so
 * callers pass this as the bare `env` option (and those that pre-merge for
 * null-filtering spread it over `process.env` themselves). Extracted from the
 * three S3 data paths per #190.
 */
export function awsCredentialEnv(credentials?: S3Credentials): Record<string, string> | undefined {
  if (!credentials) return undefined;
  return {
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    ...(credentials.sessionToken ? { AWS_SESSION_TOKEN: credentials.sessionToken } : {}),
  };
}

/**
 * What to do about a clone whose remote is not the one the server prepared at a staged prefix: this
 * folder was set up for another dataset, which happens when an upload stopped, its `.nemar` folder was
 * deleted and the next upload created a new dataset. git-annex cannot be told to forget a remote
 * (`renameremote` leaves the name taken, on 10.20261215), so the way out is the other dataset or a copy.
 */
async function otherDatasetsRemote(
  path: string,
  config: S3RemoteConfig,
  here: string,
  prepared: string | null,
): Promise<string> {
  const log = await runCommand(["git", "show", "git-annex:remote.log"], { cwd: path });
  const line = log.stdout.split("\n").find((l) => l.startsWith(`${here} `));
  const recorded = /(?:^| )fileprefix=(\S+?)\/?(?: |$)/.exec(line ?? "")?.[1];
  const other = recorded === config.prefix.replace(/\/$/, "") ? undefined : recorded;
  const otherId = /([a-z]{2}\d{6})\/objects$/.exec(other ?? "")?.[1];
  return [
    `this folder's ${config.name} (${here || "no uuid"}) is ${otherId ? `the storage of another dataset, ${otherId}` : "not the one NEMAR prepared for this dataset"}; the one for this dataset is ${prepared ?? "not prepared yet"}. Nothing was sent.`,
    ...(otherId
      ? [
          `  To go on with ${otherId}: delete the .nemar folder here and upload again with --name set to that dataset's exact name ('nemar dataset status ${otherId}' shows it).`,
        ]
      : []),
    "  To upload to this dataset: run this in the folder, which copies the files without the .git and .nemar folders, and upload the copy under the same name:",
    `    rsync -a --copy-links --exclude=.git --exclude=.nemar ./ ${shellQuote(`../${basename(path)}-copy/`)}`,
  ].join("\n");
}

/**
 * The uuid a new remote on a staged prefix has to take: the one in the marker the server wrote there
 * (ADR 0194). Upload credentials for a staged dataset may list only its own prefix, and an `initremote`
 * that is told no uuid, or another one, lists the bucket, which they refuse. A clone that already has
 * the remote adopts nothing, and its remote has to be the marker's. When the marker cannot be compared,
 * the reason is the error, because going on could only end in that refusal.
 */
async function stagedMarkerUuid(
  path: string,
  config: S3RemoteConfig,
  env: Record<string, string>,
): Promise<{ adoptUuid?: string } | { error: string; final?: boolean }> {
  const markerEnv = {
    ...env,
    ...(config.testEndpoint ? { [TEST_S3_ENDPOINT_ENV]: config.testEndpoint } : {}),
  };
  if (await annexRemoteExists(path, config.name)) {
    // Enabling it again would point a remote that is another dataset's at this prefix, and record the
    // files sent there under a uuid the prefix does not have.
    const here = (
      await runCommand(["git", "config", "--get", `remote.${config.name}.annex-uuid`], {
        cwd: path,
      })
    ).stdout.trim();
    const marker = await readBucketAnnexUuid({ ...config, env: markerEnv });
    if ("error" in marker) {
      return {
        error: `the annex-uuid marker of s3://${config.bucket}/${config.prefix}/ could not be read (${marker.error})`,
      };
    }
    if (marker.uuid === here) return {};
    return {
      error: await otherDatasetsRemote(path, config, here, marker.uuid),
      final: true,
    };
  }
  const origin = await fetchOriginAnnexBranch(path);
  const preflight = await preflightBucketAnnexUuid(path, {
    bucket: config.bucket,
    prefix: config.prefix,
    region: config.region,
    originAnnex: origin.state,
    remoteName: config.name,
    env: markerEnv,
    adoptWhenNothingPushed: true,
  });
  switch (preflight.kind) {
    case "adopt":
      return { adoptUuid: preflight.bucketUuid };
    case "conflict":
      return { error: preflight.detail };
    case "unchecked":
      return { error: `${preflight.reason}${origin.error ? ` (${origin.error})` : ""}` };
    case "clear":
      return preflight.bucketUuid === null
        ? {
            error: `NEMAR has not prepared s3://${config.bucket}/${config.prefix}/ for an upload (it has no annex-uuid marker). If running the command again does not help, write to support@nemar.org`,
          }
        : {}; // The branch just fetched records it: enabled, not initialized.
  }
}

export async function configureS3Remote(
  path: string,
  config: S3RemoteConfig,
  credentials: S3Credentials,
  warn = console.warn,
  options?: { adoptUuid?: string },
): Promise<{
  success: boolean;
  error?: string;
  /** Running the same command again meets the same error. */
  final?: boolean;
}> {
  const env: Record<string, string> = {
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  };
  if (credentials.sessionToken) {
    env.AWS_SESSION_TOKEN = credentials.sessionToken;
  }

  // git-annex emits "Remote origin not usable by git-annex; setting
  // annex-ignore" on first probe of an unrelated origin. Pre-set the flag
  // so the message does not get mixed into our error stderr.
  const configResult = await runCommand(["git", "config", "remote.origin.annex-ignore", "true"], {
    cwd: path,
  });
  if (configResult.exitCode !== 0) {
    warn(`Warning: could not set remote.origin.annex-ignore: ${configResult.stderr.trim()}`);
  }

  let adoptUuid = options?.adoptUuid;
  if (isStagedObjectsPrefix(config.prefix) && adoptUuid === undefined) {
    const marker = await stagedMarkerUuid(path, config, env);
    if ("error" in marker) return { success: false, ...marker };
    adoptUuid = marker.adoptUuid;
  }

  try {
    const { expectedS3Remote, verifyExpectedRemotes } = await import("./remote-verify.js");
    const configured = await initOrEnableSpecialRemote(
      path,
      config.name,
      configureS3RemoteArgs(config),
      env,
      warn,
      { adoptUuid },
    );
    if (!configured.success) return configured;
    // An existing remote was enabled (an upload resumed, a push from a clone): git-annex
    // 10.20261113 and later leaves it unverified and refuses `git annex copy --to` it (#2675).
    // Vouched for only as the remote configured here, its bucket marker read with these
    // credentials; a remote just initialized is already verified, and this is a no-op.
    const vouched = await verifyExpectedRemotes(
      path,
      { [config.name]: expectedS3Remote(config, env) },
      { only: [config.name] },
    );
    return vouched.ok ? { success: true } : { success: false, error: vouched.error };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { success: false, error: `S3 remote configuration failed: ${message}` };
  }
}

/**
 * Clear cached S3 credentials from git-annex's local credential store.
 *
 * git-annex caches AWS credentials in .git/annex/creds/ during initremote.
 * When using STS temporary credentials, these expire and cause 403 errors
 * on subsequent downloads instead of falling back to publicurl.
 * Call this after upload completes so downloads use publicurl.
 */
export async function clearAnnexCredentials(path: string): Promise<void> {
  const { join } = await import("node:path");
  const { readdirSync, unlinkSync } = await import("node:fs");
  const credsDir = join(path, ".git", "annex", "creds");
  let files: string[];
  try {
    files = readdirSync(credsDir);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    console.warn(`Warning: Could not read ${credsDir}: ${(e as Error).message}`);
    return;
  }
  for (const file of files) {
    try {
      unlinkSync(join(credsDir, file));
    } catch (e: unknown) {
      console.warn(`Warning: Could not delete ${file}: ${(e as Error).message}`);
    }
  }
}

/**
 * Enable an existing S3 special remote in a cloned repository.
 *
 * After `git clone` + `git annex init`, the remote config exists in the git-annex
 * branch but is not active locally. This function enables it so `git annex get`
 * can fetch from the S3 publicurl without write credentials.
 *
 * Returns success even if the remote doesn't exist (old datasets without S3 remote),
 * so callers don't need to handle backward compatibility.
 *
 * `listed` is where the server says the objects are, when the caller asked. A clone from before its dataset
 * was published takes the new place first, and is not enabled when it cannot (`beforeEnablingRemote`).
 */
export async function enableS3Remote(
  path: string,
  remoteName = "nemar-s3",
  credentials?: S3Credentials,
  listed?: Pick<S3RemoteConfig, "bucket" | "prefix" | "region">,
): Promise<{ success: boolean; enabled: boolean; error?: string }> {
  try {
    const { beforeEnablingRemote } = await import("./remote-verify.js");
    const before = await beforeEnablingRemote(path, remoteName, listed);
    if ("problem" in before) return { success: false, enabled: false, error: before.problem };
    if (before.next === "enabled") return { success: true, enabled: true };
    const env = awsCredentialEnv(credentials) ?? {};

    const { stderr, exitCode } = await runCommand(["git", "annex", "enableremote", remoteName], {
      cwd: path,
      ...(Object.keys(env).length > 0 && {
        env: Object.fromEntries(
          Object.entries({ ...process.env, ...env }).filter(
            (e): e is [string, string] => e[1] != null,
          ),
        ),
      }),
    });

    if (exitCode === 0) {
      return { success: true, enabled: true };
    }

    // Remote not found in git-annex branch (old dataset) - not an error
    if (
      stderr.includes("there is no special remote named") ||
      stderr.includes("not a special remote") ||
      stderr.includes("Unknown remote") ||
      stderr.includes("not found")
    ) {
      return { success: true, enabled: false };
    }

    return { success: false, enabled: false, error: stderr.trim() };
  } catch (e) {
    return { success: false, enabled: false, error: (e as Error).message };
  }
}

/**
 * Valid remote name pattern (alphanumeric, dash, underscore, dot).
 */
const VALID_REMOTE_NAME = /^[a-zA-Z0-9._-]+$/;

/**
 * The canonical NEMAR S3 remote name. Created by `configureS3Remote` and
 * `import-openneuro.ts` for every NEMAR-managed dataset.
 */
export const NEMAR_S3_REMOTE_NAME = "nemar-s3";

/**
 * Returns true when `git config remote.<name>.annex-ignore` is `true`.
 * `annex-ignore` is set for inherited or read-only S3 remotes that we should
 * never select as an upload target (e.g., OpenNeuro's `s3-PUBLIC` after import).
 */
async function isAnnexIgnoredRemote(datasetPath: string, name: string): Promise<boolean> {
  const { stdout, exitCode } = await runCommand(["git", "config", `remote.${name}.annex-ignore`], {
    cwd: datasetPath,
  });
  if (exitCode !== 0) return false;
  return stdout.trim().toLowerCase() === "true";
}

/**
 * Get names of S3-type git-annex special remotes configured in a dataset.
 * Uses git config to detect remotes with S3-related configuration.
 * Skips any remote where `remote.<name>.annex-ignore=true` so inherited or
 * read-only S3 remotes (e.g., OpenNeuro's `s3-PUBLIC`) are never selected as
 * an upload target. Returns empty array if no usable S3 remotes are found.
 */
export async function getAnnexS3Remotes(datasetPath: string): Promise<string[]> {
  const candidates: string[] = [];

  // Primary: check git config for S3-configured remotes
  const { stdout: remoteList, exitCode: listCode } = await runCommand(
    ["git", "config", "--get-regexp", "^remote\\..*\\.annex-s3"],
    {
      cwd: datasetPath,
    },
  );

  if (listCode === 0 && remoteList.trim()) {
    for (const line of remoteList.trim().split("\n")) {
      const match = line.match(/^remote\.(.+?)\.annex-/);
      if (match && VALID_REMOTE_NAME.test(match[1])) {
        candidates.push(match[1]);
      }
    }
  }

  // Fallback: parse git-annex info --json for remote descriptions
  if (candidates.length === 0) {
    const {
      stdout: infoJson,
      exitCode: jsonCode,
      stderr: infoStderr,
    } = await runCommand(["git", "annex", "info", "--json"], { cwd: datasetPath });

    if (jsonCode !== 0) {
      if (infoStderr.trim()) {
        console.error(`git annex info failed: ${infoStderr.trim()}`);
      }
      return [];
    }

    if (!infoJson.trim()) return [];

    let info: Record<string, unknown>;
    try {
      info = JSON.parse(infoJson);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`Failed to parse git-annex info JSON: ${msg}`);
      return [];
    }

    const repos = [
      ...(Array.isArray(info["trusted repositories"]) ? info["trusted repositories"] : []),
      ...(Array.isArray(info["semitrusted repositories"]) ? info["semitrusted repositories"] : []),
      ...(Array.isArray(info["untrusted repositories"]) ? info["untrusted repositories"] : []),
    ];

    for (const repo of repos) {
      if (!repo?.description?.includes("[")) continue;
      const nameMatch = repo.description.match(/\[(.+?)\]/);
      if (!nameMatch) continue;

      const name = nameMatch[1];
      if (!VALID_REMOTE_NAME.test(name)) continue;

      const { stdout: typeOut } = await runCommand(["git", "config", `remote.${name}.annex-s3`], {
        cwd: datasetPath,
      });
      if (typeOut.trim()) candidates.push(name);
    }
  }

  const unique = [...new Set(candidates)];
  const usable: string[] = [];
  for (const name of unique) {
    if (await isAnnexIgnoredRemote(datasetPath, name)) continue;
    usable.push(name);
  }
  return usable;
}

/**
 * Mark inherited git-annex remotes as `annex-ignore=true` so subsequent
 * `nemar dataset push` calls never pick them as upload targets. Skips
 * remotes that aren't configured. Returns the list of names that were
 * actually marked. Warnings (non-fatal) are written to `onWarn` if provided
 * so callers can surface them through their existing UI.
 *
 * Defaults to the upstream OpenNeuro mirror remotes (`s3-PUBLIC`,
 * `s3-PRIVATE`). The exemplar clone tool (epic #923 Phase 5) reuses this
 * with `["nemar-s3"]` to disable the inherited PRODUCTION nemar-s3 remote a
 * cloned nm/on source carries, before configuring a fresh dev-bucket remote.
 */
export async function markInheritedOpenNeuroRemotesIgnored(
  datasetPath: string,
  onWarn?: (remote: string, error: string) => void,
  remoteNames: string[] = ["s3-PUBLIC", "s3-PRIVATE"],
): Promise<string[]> {
  const marked: string[] = [];
  for (const inherited of remoteNames) {
    const exists = await runCommand(["git", "config", `remote.${inherited}.annex-uuid`], {
      cwd: datasetPath,
    });
    if (exists.exitCode !== 0 || !exists.stdout.trim()) continue;
    const ignore = await runCommand(["git", "config", `remote.${inherited}.annex-ignore`, "true"], {
      cwd: datasetPath,
    });
    if (ignore.exitCode !== 0) {
      onWarn?.(inherited, ignore.stderr.trim() || "unknown error");
      continue;
    }
    marked.push(inherited);
  }
  return marked;
}

/**
 * Pick the best S3 remote for upload from the candidates returned by
 * {@link getAnnexS3Remotes}. Prefers the canonical `nemar-s3` remote name,
 * then any remote whose annex description equals `[nemar-s3]`, then the first
 * remaining candidate. Returns null if the list is empty.
 *
 * This handles datasets imported from OpenNeuro that still have the inherited
 * `s3-PUBLIC` / `s3-PRIVATE` remotes alongside `nemar-s3` even when those
 * remotes are not annex-ignored: we always prefer the NEMAR-owned bucket.
 */
export async function selectAnnexS3Remote(
  datasetPath: string,
  remotes: string[],
): Promise<string | null> {
  if (remotes.length === 0) return null;
  if (remotes.length === 1) return remotes[0];

  if (remotes.includes(NEMAR_S3_REMOTE_NAME)) return NEMAR_S3_REMOTE_NAME;

  // Tiebreaker: pick the remote whose git-annex description equals [nemar-s3].
  // Useful if a future repo renames the git remote but keeps the description.
  const { stdout: infoJson, exitCode } = await runCommand(["git", "annex", "info", "--json"], {
    cwd: datasetPath,
  });
  if (exitCode === 0 && infoJson.trim()) {
    try {
      const info = JSON.parse(infoJson) as Record<string, unknown>;
      const repos = [
        ...(Array.isArray(info["trusted repositories"]) ? info["trusted repositories"] : []),
        ...(Array.isArray(info["semitrusted repositories"])
          ? info["semitrusted repositories"]
          : []),
        ...(Array.isArray(info["untrusted repositories"]) ? info["untrusted repositories"] : []),
      ];
      for (const repo of repos) {
        if (repo?.description !== `[${NEMAR_S3_REMOTE_NAME}]`) continue;
        const uuid = typeof repo.uuid === "string" ? repo.uuid : null;
        if (!uuid) continue;
        for (const candidate of remotes) {
          const { stdout } = await runCommand(["git", "config", `remote.${candidate}.annex-uuid`], {
            cwd: datasetPath,
          });
          if (stdout.trim() === uuid) return candidate;
        }
      }
    } catch (parseError) {
      // Malformed `git annex info --json` usually means a corrupted git-annex
      // branch or a version mismatch — both worth surfacing so the user knows
      // why the description tiebreaker was skipped before we fall through.
      const msg = parseError instanceof Error ? parseError.message : String(parseError);
      console.warn(`Could not parse git annex info JSON for remote selection: ${msg}`);
    }
  }

  return remotes[0];
}

// ---------------------------------------------------------------------------
// The bucket's annex-uuid against the git-annex branch (#1320)
// ---------------------------------------------------------------------------

export { uuidsNamedInRemoteLog };

/** The bucket marker compared with the UUIDs recorded in Git. */
export type AnnexUuidPreflight =
  | { kind: "clear"; bucketUuid: string | null }
  | { kind: "adopt"; bucketUuid: string }
  /** The comparison could not be made; the caller proceeds as before the preflight existed. */
  | { kind: "unchecked"; reason: string }
  | { kind: "conflict"; bucketUuid: string; branchUuids: string[]; detail: string };

/**
 * What prepare's Step 4b got from origin's git-annex branch: `merged` into the clone, `absent`
 * (origin has none: a first import, or an attempt that never pushed one), or `failed` (the fetch
 * failed for another reason, or the merge failed), in which case the clone's branch says nothing
 * reliable about which remotes the dataset records.
 */
export type OriginAnnexState = "merged" | "absent" | "failed";

/**
 * Step 4b of prepare: fetch origin's git-annex branch and merge it into the clone's, and say which
 * of {@link OriginAnnexState} it reached. `absent` is `git ls-remote --exit-code`'s status 2 (origin
 * answered and has no such ref), never git's message, which is localized; any other failure is
 * `failed`, never mistaken for an origin with no branch.
 */
export async function fetchOriginAnnexBranch(
  datasetPath: string,
): Promise<{ state: OriginAnnexState; error?: string }> {
  const listed = await runCommand(
    ["git", "ls-remote", "--exit-code", "origin", "refs/heads/git-annex"],
    { cwd: datasetPath },
  );
  if (listed.exitCode === 2) return { state: "absent" };
  if (listed.exitCode !== 0) return { state: "failed", error: listed.stderr.trim() };
  const fetched = await runCommand(["git", "fetch", "origin", "git-annex"], { cwd: datasetPath });
  if (fetched.exitCode !== 0) return { state: "failed", error: fetched.stderr.trim() };
  const merged = await runCommand(["git", "annex", "merge"], { cwd: datasetPath });
  if (merged.exitCode !== 0) return { state: "failed", error: merged.stderr.trim() };
  return { state: "merged" };
}

const ANNEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function manualAnnexUuidAdoption(
  bucketUuid: string | null,
  remoteArgs: string[],
  name: string,
): string {
  if (bucketUuid !== null && !ANNEX_UUID_RE.test(bucketUuid)) {
    return "Delete nothing. The marker is not a uuid. Reconcile per nemarOrg/nemar-cli#1320.";
  }
  const uuid = bucketUuid ?? "BUCKET_UUID";
  const markerNeeded =
    bucketUuid === null ? "If a marker exists, substitute its uuid for BUCKET_UUID. " : "";
  return `${markerNeeded}Delete nothing. Once a person has confirmed that no clone records ${uuid} for another remote, adopt it by hand in a clone of origin with its git-annex branch fetched: git annex initremote ${name} ${remoteArgs.join(" ")} uuid=${uuid}, then git push origin git-annex, then re-run. Otherwise reconcile per nemarOrg/nemar-cli#1320.`;
}

/**
 * The rules of “An orphaned annex-uuid marker is adopted, never deleted”, and one of its own for a
 * staged prefix, whose marker is no orphan: the server wrote it for whoever sets the remote up first
 * (ADR 0165, amendment of 2026-12-21). So it is adopted even when origin has a git-annex branch that
 * names no such remote, which is what a deposit with no data file leaves. Two clones that do so take
 * the same uuid, and are the same remote.
 */
function decideAnnexUuidPreflight(args: {
  bucketUuid: string | null;
  branchUuids: string[];
  originHasAnnexBranch: boolean;
  adopt: boolean;
  assigned: boolean;
  remoteArgs: string[];
  name: string;
}): AnnexUuidPreflight {
  const { bucketUuid, branchUuids, remoteArgs, name } = args;
  if (bucketUuid === null) return { kind: "clear", bucketUuid: null };
  if (branchUuids.length === 1 && branchUuids[0] === bucketUuid) {
    return { kind: "clear", bucketUuid };
  }
  const recovery = manualAnnexUuidAdoption(bucketUuid, remoteArgs, name);
  if (branchUuids.length === 0 && args.originHasAnnexBranch && !args.assigned) {
    return {
      kind: "unchecked",
      reason: `Bucket ${bucketUuid}; branch none. Origin has a git-annex branch. ${recovery}`,
    };
  }
  if (args.adopt && branchUuids.length === 0 && ANNEX_UUID_RE.test(bucketUuid)) {
    return { kind: "adopt", bucketUuid };
  }
  const branch = branchUuids.length === 0 ? "none" : branchUuids.join(",");
  return {
    kind: "conflict",
    bucketUuid,
    branchUuids,
    detail: `bucket ${bucketUuid}; branch ${branch}. ${recovery}`,
  };
}

/**
 * The `nemar-s3` uuids the clone's git-annex branch records, or why they cannot be read. A missing
 * branch or a branch without `remote.log` records none; any other git failure is unknown.
 */
async function branchNemarS3Uuids(
  datasetPath: string,
  remoteName: string = NEMAR_S3_REMOTE_NAME,
): Promise<{ uuids: string[] } | { error: string }> {
  const branch = await runCommand(
    ["git", "rev-parse", "--verify", "--quiet", "refs/heads/git-annex^{commit}"],
    { cwd: datasetPath },
  );
  // `--verify --quiet` exits 1 with nothing on stderr for a ref that does not exist.
  if (branch.exitCode === 1 && branch.stderr.trim() === "") return { uuids: [] };
  if (branch.exitCode !== 0) return { error: `git rev-parse failed: ${branch.stderr.trim()}` };
  const listed = await runCommand(
    ["git", "ls-tree", "--name-only", "git-annex", "--", "remote.log"],
    {
      cwd: datasetPath,
    },
  );
  if (listed.exitCode !== 0) return { error: `git ls-tree failed: ${listed.stderr.trim()}` };
  if (listed.stdout.trim() === "") return { uuids: [] };
  const shown = await runCommand(["git", "show", "git-annex:remote.log"], { cwd: datasetPath });
  if (shown.exitCode !== 0) return { error: `reading remote.log failed: ${shown.stderr.trim()}` };
  return { uuids: uuidsNamedInRemoteLog(shown.stdout, remoteName) };
}

/** How long each of the marker's two requests may take, unless a caller (a test) says less. */
const MARKER_TIMEOUT_MS = 30_000;
/** The listing asks for one key (`max-keys=1`); its answer is a few hundred bytes. */
const MARKER_LIST_MAX_BYTES = 64 * 1024;
/** The marker holds one uuid (36 characters and a newline). */
const MARKER_MAX_BYTES = 1024;

/**
 * The credentials the marker is read with: `env`'s when it names an access key (every caller's
 * case: NEMAR's upload credentials, or the environment's, through `awsCredentialEnv`), otherwise
 * this process's environment, as the aws CLI this replaced would have inherited them. Nothing else
 * is read (no profile, no instance metadata); without a key and a secret there is no answer.
 */
function markerCredentials(
  env: Record<string, string> | undefined,
): { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | null {
  const source: Record<string, string | undefined> = env?.AWS_ACCESS_KEY_ID ? env : process.env;
  const accessKeyId = source.AWS_ACCESS_KEY_ID;
  const secretAccessKey = source.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) return null;
  const sessionToken = source.AWS_SESSION_TOKEN || undefined;
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/**
 * The URL a bucket's requests go to, with no trailing slash: the test stand-in path-style when
 * `testEndpoint` is set (a trailing slash dropped), else AWS's virtual host
 * (`<bucket>.s3.<region>.amazonaws.com`), or path-style for a name with a dot, which a virtual
 * host's certificate does not cover. Pure.
 */
export function bucketBaseUrl(args: {
  bucket: string;
  region: string;
  testEndpoint?: string;
}): string {
  const { bucket, region, testEndpoint } = args;
  return testEndpoint
    ? `${testEndpoint.replace(/\/+$/, "")}/${encodeURIComponent(bucket)}`
    : bucket.includes(".")
      ? `https://s3.${region}.amazonaws.com/${encodeURIComponent(bucket)}`
      : `https://${bucket}.s3.${region}.amazonaws.com`;
}

/**
 * Where the annex-uuid marker of `prefix` in `bucket` is read: its key, the listing that tells
 * whether it is there, and the object itself. The bucket is the test stand-in path-style when
 * `testEndpoint` is set (a trailing slash dropped), else AWS's virtual host
 * (`<bucket>.s3.<region>.amazonaws.com`, where the aws CLI sent these requests), or path-style for
 * a name with a dot, which a virtual host's certificate does not cover. The listing asks for one
 * key: a key sorts before every longer key it is a prefix of, so when the marker exists it is the
 * first key listed under its own name. Pure, exported for its unit test.
 */
export function bucketMarkerUrls(args: {
  bucket: string;
  prefix: string;
  region: string;
  testEndpoint?: string;
}): { key: string; list: string; object: string } {
  const key = `${args.prefix.replace(/\/$/, "")}/annex-uuid`;
  const bucketUrl = bucketBaseUrl(args);
  const query = new URLSearchParams({ "list-type": "2", prefix: key, "max-keys": "1" });
  return {
    key,
    list: `${bucketUrl}/?${query.toString()}`,
    object: `${bucketUrl}/${key.split("/").map(encodeURIComponent).join("/")}`,
  };
}

/** XML text as S3 escapes it, back to the characters. */
export function xmlText(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * One signed GET, its body read up to `maxBytes`: the text of a 2xx answer, or why there is none
 * (no answer within `timeoutMs`, a network failure, a redirect, a status other than 2xx with S3's
 * error code when it sent one, or a body over the cap). A redirect is never followed, so the signed
 * headers go to no other host; it is answered at once, naming its status and, when S3 says so, the
 * bucket's region. Never retried and never throws. A failure that had an HTTP answer carries its
 * `status`; one without (no answer, a network failure) carries none, which is how a caller tells
 * an answer from the lack of one.
 */
export async function signedGet(
  client: AwsClient,
  url: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ status: number; body: string } | { error: string; status?: number }> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(await client.sign(url, { method: "GET", signal, redirect: "manual" }));
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel();
      const region = res.headers.get("x-amz-bucket-region");
      return {
        error: `HTTP ${res.status}, a redirect, not followed${region ? ` (the bucket is in ${region})` : ""}`,
        status: res.status,
      };
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let over = false;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        over = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    const body = new TextDecoder().decode(Buffer.concat(chunks));
    if (!res.ok) {
      const code = /<Code>([^<]{1,100})<\/Code>/.exec(body)?.[1];
      return { error: `HTTP ${res.status}${code ? ` ${code}` : ""}`, status: res.status };
    }
    if (over) return { error: `the answer is larger than ${maxBytes} bytes`, status: res.status };
    return { status: res.status, body };
  } catch (err) {
    if (signal.aborted) return { error: `no answer within ${timeoutMs} ms` };
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The annex-uuid git-annex keeps at an S3 prefix: the uuid of the special remote that bucket prefix
 * belongs to, null when there is none, or why it could not be told. Listed first and read second,
 * so an absent marker is told apart from one this run cannot read: a GET alone would answer a
 * missing key 404 only to credentials that may also list the bucket, and 403 otherwise, and the
 * listing is what the aws CLI version of this read relied on.
 *
 * The CLI makes both requests itself, signed with Signature Version 4 (`aws4fetch`), so no `aws`
 * CLI is needed (owner, 2026-12-03). `env` carries the credentials (see `markerCredentials`) and,
 * for a test, `NEMAR_TEST_S3_ENDPOINT`, honored only as {@link loopbackTestEndpoint} honors it.
 * Each request is bounded by `timeoutMs` (default 30 seconds) and a body cap, and is never retried
 * or redirected.
 */
export async function readBucketAnnexUuid(args: {
  bucket: string;
  prefix: string;
  region: string;
  env?: Record<string, string>;
  /** Per request; a test shortens it. */
  timeoutMs?: number;
}): Promise<{ uuid: string | null } | { error: string }> {
  // Never an endpoint a user's or CI's shell carries (AWS_ENDPOINT_URL*): only a test's stand-in
  // on this machine, named in NEMAR_TEST_S3_ENDPOINT (#2675).
  const testEndpoint = loopbackTestEndpoint(
    args.env?.[TEST_S3_ENDPOINT_ENV] ?? process.env[TEST_S3_ENDPOINT_ENV],
  );
  const urls = bucketMarkerUrls({ ...args, testEndpoint });
  const key = urls.key;
  const uuidObject = `s3://${args.bucket}/${key}`;
  const credentials = markerCredentials(args.env);
  if (!credentials) {
    return { error: `listing ${uuidObject} failed: no AWS credentials to sign with` };
  }
  const client = new AwsClient({ ...credentials, region: args.region, service: "s3" });
  const timeoutMs = args.timeoutMs ?? MARKER_TIMEOUT_MS;

  const listed = await signedGet(client, urls.list, MARKER_LIST_MAX_BYTES, timeoutMs);
  if ("error" in listed) return { error: `listing ${uuidObject} failed: ${listed.error}` };
  if (!listed.body.includes("<ListBucketResult")) {
    return { error: `listing ${uuidObject} was unreadable: the answer is not a bucket listing` };
  }
  const keys = [...listed.body.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>/g)].map((m) =>
    xmlText(m[1] as string),
  );
  if (!keys.includes(key)) return { uuid: null };

  const got = await signedGet(client, urls.object, MARKER_MAX_BYTES, timeoutMs);
  if ("error" in got) return { error: `reading ${uuidObject} failed: ${got.error}` };
  const uuid = got.body.trim();
  if (uuid === "") return { error: `reading ${uuidObject} failed: the marker is empty` };
  return { uuid };
}

interface AnnexUuidPreflightOptions {
  bucket: string;
  prefix: string;
  region: string;
  originAnnex: OriginAnnexState;
  /** The remote the branch is asked about; absent is `nemar-s3`. */
  remoteName?: string;
  /** Allow adoption when origin lacks a git-annex branch and the tree records no named remote. */
  adoptWhenNothingPushed?: true;
  /** Credentials and, in a test, the loopback S3 endpoint. */
  env?: Record<string, string>;
}

/** Compare the bucket marker with the remote recorded after merging origin's git-annex branch. */
export function preflightBucketAnnexUuid(
  datasetPath: string,
  args: AnnexUuidPreflightOptions & { adoptWhenNothingPushed?: undefined },
): Promise<Exclude<AnnexUuidPreflight, { kind: "adopt" }>>;
export function preflightBucketAnnexUuid(
  datasetPath: string,
  args: AnnexUuidPreflightOptions,
): Promise<AnnexUuidPreflight>;
export async function preflightBucketAnnexUuid(
  datasetPath: string,
  args: AnnexUuidPreflightOptions,
): Promise<AnnexUuidPreflight> {
  const { bucket, prefix, region } = args;
  const name = args.remoteName ?? NEMAR_S3_REMOTE_NAME;
  const remoteArgs = buildS3RemoteArgs({ name, bucket, prefix, region });
  const read = await readBucketAnnexUuid(args);
  if (args.originAnnex === "failed") {
    const uuid = "uuid" in read ? read.uuid : null;
    const marker = "uuid" in read ? (uuid ?? "none") : "unknown";
    return {
      kind: "unchecked",
      reason: `Bucket ${marker}; branch unknown (origin's git-annex branch could not be fetched or merged). ${manualAnnexUuidAdoption(uuid, remoteArgs, name)}`,
    };
  }
  if ("error" in read) {
    return {
      kind: "unchecked",
      reason: `Bucket uuid unknown; branch unchecked. ${read.error}. ${manualAnnexUuidAdoption(null, remoteArgs, name)}`,
    };
  }
  const bucketUuid = read.uuid;

  const branch = await branchNemarS3Uuids(datasetPath, name);
  if ("error" in branch) {
    return {
      kind: "unchecked",
      reason: `Bucket ${bucketUuid ?? "none"}; branch unknown. ${branch.error}. ${manualAnnexUuidAdoption(bucketUuid, remoteArgs, name)}`,
    };
  }
  const originBranch = await runCommand(
    ["git", "rev-parse", "--verify", "--quiet", "refs/remotes/origin/git-annex"],
    { cwd: datasetPath },
  );
  const assigned = args.adoptWhenNothingPushed === true && isStagedObjectsPrefix(prefix);
  return decideAnnexUuidPreflight({
    bucketUuid,
    branchUuids: branch.uuids,
    originHasAnnexBranch: args.originAnnex === "merged" || originBranch.exitCode === 0,
    adopt: assigned || (args.adoptWhenNothingPushed === true && originBranch.exitCode === 1),
    assigned,
    remoteArgs,
    name,
  });
}

/**
 * What prepare does with a preflight answer: refuse a conflict with its detail (the caller raises
 * it as `[nemar-annex-uuid-conflict]`), reuse an orphan's UUID, or configure the remote as
 * before with a warning when the comparison was unchecked.
 */
export function annexUuidPreflightAction(
  result: AnnexUuidPreflight,
): { refuse: string } | { warn: string } | { adopt: string } | { proceed: true } {
  if (result.kind === "conflict") return { refuse: result.detail };
  if (result.kind === "adopt") return { adopt: result.bucketUuid };
  if (result.kind === "unchecked") {
    return {
      warn: `Warning: could not compare the bucket's annex-uuid with the git-annex branch. Configuring the remote as before. ${result.reason}`,
    };
  }
  return { proceed: true };
}
