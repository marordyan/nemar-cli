#!/usr/bin/env bun
/**
 * End the grace period of ONE promoted dataset early (ADR 0194, #3323): remove every version and every delete
 * marker under `prepublish/<id>/`, for good. A scrub needs it, because a staged copy, or a version of one
 * under a delete marker, still holds the bytes the scrub replaces. In any other case leave it to the daily
 * job (`backend/src/services/staged-cleanup.ts`), which waits 14 days and keeps the versions 30 days more.
 *
 * THE OWNER RUNS IT, with the role `nemar-ops-cleanup`: the Worker may not delete a version. No agent does.
 * `.context/sts-policy-canary-runbook.md`, section 14, has the steps.
 *
 * It asks what the daily job asks, by the same code (`backend/src/services/staged-copy.ts`), but for the 14
 * days: the row is `public`, the promotion finished, the look for late files is done and kept nothing,
 * origin's git-annex branch names the public root, and every staged file has a public one that answers for
 * it. ONE THAT HAS NONE REFUSES THE WHOLE RUN; nothing is deleted then.
 *
 * What is deleted is the list of versions made BEFORE the files were checked, by version id. So a file that
 * arrives meanwhile is not in it, and stays. A name that only a delete marker is left of needs no public file. Every file is checked before the first delete, and again in
 * groups, each right before its own versions go: when a public file has gone or changed since, it stops there. Nothing here is ever locked, and no lock is bypassed. It is done
 * only when a listing of versions shows none.
 *
 * Without --execute it reads and deletes nothing.
 */

import { join } from "node:path";
import { parseArgs } from "node:util";
import { recordPlace } from "../backend/src/services/annex-repoint.js";
import {
  type ListedObject,
  type S3Io,
  listObjectsAfter,
} from "../backend/src/services/s3-object-copy.js";
import {
  FILES_AT_ONCE,
  type ForEachFile,
  type PromotedRoots,
  type Standing,
  type Verdict,
  finishedAtMs,
  judgeStaged,
  promotedDataset,
  recordedPlace,
  standingSql,
  whyNotDeletable,
} from "../backend/src/services/staged-copy.js";
import {
  type StagedRoot,
  assertUnderStagedRoot,
  hasDotSegment,
  isPrepublishRoot,
  promotionRoots,
} from "../shared/storage-location.js";
import { parseWranglerJson } from "./lib/wrangler-json.js";
import {
  type CredentialSource,
  DATASET_ID,
  DEFAULT_TIMEOUT_MS,
  DELETE_BATCH_MAX,
  EXIT,
  type PrefixEntry,
  type S3Ctx,
  TempArea,
  type VersionRef,
  cliCredentialSource,
  countWords,
  createAwsRunner,
  deleteVersions,
  formatWordCounts,
  hasAnyVersion,
  installSignalCleanup,
  listPrefixVersions,
  requireAwsCliVersion,
  runPool,
} from "./scrub/s3/s3-lib.js";
import { bucketBaseUrl, testEndpointProblem } from "./sts-policy-canary.js";

const BACKEND = join(import.meta.dir, "..", "backend");
const REGION = "us-east-2";
/** Requests to S3 under way at once while files are checked. */
const IN_FLIGHT = 8;
/** Kept files named on the terminal. */
const NAMED = 50;

/** A bucket and the database that says what is in it. Chosen together, so one is never read for the other. */
const PLACES = {
  production: { bucket: "nemar", database: ["nemar-db"] },
  dev: { bucket: "nemar-dev", database: ["nemar-db-dev", "--env", "dev"] },
} as const;

/** The run stops here on purpose, and nothing was deleted. */
class Refused extends Error {}

const HELP = `Usage: bun run scripts/prepublish-purge.ts <dataset id> [--dev] [--execute]

Ends the grace period of one published dataset early: removes every version and delete marker under
prepublish/<id>/, once every file there has a public one that answers for it. Without --execute it
only reads, and says what it would delete. --dev works on the dev bucket and the dev database.
Credentials: the role nemar-ops-cleanup, as the aws command finds it. Also needed: cfman (to read the
database) and gh, signed in. Runbook: .context/sts-policy-canary-runbook.md, section 14.`;

interface Options {
  id: string;
  place: (typeof PLACES)[keyof typeof PLACES];
  execute: boolean;
  testEndpoint: string | undefined;
}

async function outputOf(what: string, cmd: string[], cwd?: string): Promise<string> {
  let proc: Bun.Subprocess<"ignore", "pipe", "inherit">;
  try {
    proc = Bun.spawn({ cmd, cwd, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  } catch {
    throw new Error(`${what}: ${cmd[0]} could not be started`);
  }
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`${what}: ${cmd[0]} ended with ${code}`);
  return out;
}

/** The dataset's row and its promotion's, read now. No row is null; an answer that is not one throws. */
async function readStanding({ id, place }: Options): Promise<Standing | null> {
  const what = "reading the dataset's row";
  const out = await outputOf(
    what,
    // biome-ignore format: one command
    ["bunx", "cfman", "wrangler", "--account", "sccn", "d1", "execute", ...place.database, "--remote",
      "--json", "--command", standingSql(`'${id}'`), "-c", "wrangler-sccn.toml"],
    BACKEND,
  );
  const results = parseWranglerJson(out)?.[0]?.results;
  if (!Array.isArray(results) || results.length > 1) throw new Error(`${what}: no usable answer`);
  return (results[0] as Standing | undefined) ?? null;
}

const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A staged file that may not go, and why. */
interface Problem {
  key: string;
  because: string;
}

/**
 * Some of the staged files, in key order, with every version and marker of theirs and of the names between
 * them. `after` is the last staged file before them. A group is checked and then deleted before the next one.
 */
export interface Group {
  files: ListedObject[];
  after: string | null;
  refs: VersionRef[];
}

/** Every file that is current under the staged root, in key order. */
async function listStaged(io: S3Io, root: StagedRoot): Promise<ListedObject[]> {
  const files: ListedObject[] = [];
  for (let after: string | null = null; ; ) {
    const page = await listObjectsAfter(io, root, after);
    for (const file of page.objects) files.push(file);
    after = page.objects.at(-1)?.key ?? null;
    if (!page.more) return files;
  }
}

/**
 * The versions in groups of at most {@link FILES_AT_ONCE} current files, and of one request's worth. Sorted as
 * S3 sorts names, by their bytes, because a listing of versions has each page's markers after its versions: so
 * a group is one stretch of names, and what is listed of the public side for it is that stretch.
 */
export function groupsOf(
  versions: ReadonlyArray<Pick<PrefixEntry, "key" | "versionId">>,
  staged: readonly ListedObject[],
): Group[] {
  const files = new Map(staged.map((file) => [file.key, file]));
  const refsOf = new Map<string, VersionRef[]>();
  for (const { key, versionId } of versions) {
    const refs = refsOf.get(key) ?? [];
    refs.push({ key, versionId });
    refsOf.set(key, refs);
  }
  const groups: Group[] = [];
  let group: Group = { files: [], after: null, refs: [] };
  for (const key of [...refsOf.keys()].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )) {
    if (group.files.length === FILES_AT_ONCE || group.refs.length >= DELETE_BATCH_MAX) {
      groups.push(group);
      group = { files: [], after: group.files.at(-1)?.key ?? group.after, refs: [] };
    }
    const file = files.get(key);
    if (file) group.files.push(file);
    for (const ref of refsOf.get(key) ?? []) group.refs.push(ref);
  }
  groups.push(group);
  return groups;
}

/**
 * A file that was current when the versions were listed and is not now, which the groups do not judge. One
 * that is hidden, its latest version a delete marker, needs nobody's answer, whatever its name.
 */
function vanished(versions: readonly PrefixEntry[], groups: readonly Group[]): Problem[] {
  const judged = new Set(groups.flatMap((group) => group.files.map((file) => file.key)));
  return versions
    .filter(({ key, kind, isLatest }) => kind === "version" && isLatest && !judged.has(key))
    .map(({ key }) => ({ key, because: "not checked" }));
}

/** The names that are hidden: the latest version of each is a delete marker, so no file is there now. */
export function hiddenKeys(
  versions: ReadonlyArray<Pick<PrefixEntry, "key" | "kind" | "isLatest">>,
): Set<string> {
  return new Set(versions.filter((v) => v.kind === "marker" && v.isLatest).map((v) => v.key));
}

/**
 * Throw unless the versions of `key` may be deleted here: it is a key of the staged copy as
 * `assertUnderStagedRoot` has it, or its name is one no path can carry, and then it has to begin with this very
 * root as it is written, and to be hidden. That is enough for a delete by version id, which names its keys in
 * the request's body, where nothing resolves them; it would not be for one that names a key in its path.
 */
export function assertPurgeable(root: StagedRoot, key: string, hidden: ReadonlySet<string>): void {
  if (hasDotSegment(key) && isPrepublishRoot(root) && key.startsWith(root) && hidden.has(key))
    return;
  assertUnderStagedRoot(root, key);
}

function sayProblems(problems: readonly Problem[]): void {
  for (const { key, because } of problems.slice(0, NAMED)) console.log(`  ${because}: ${key}`);
  if (problems.length > NAMED) console.log(`  and ${problems.length - NAMED} more`);
}

async function purge(options: Options, ctx: S3Ctx, credentials: CredentialSource): Promise<number> {
  const { id, place, execute, testEndpoint } = options;
  const roots: PromotedRoots = promotionRoots(id);
  /** Made anew for each group: the credentials of a role end after an hour or so. */
  const s3 = async (): Promise<S3Io> => {
    const env = await credentials.env();
    return {
      options: {
        bucket: place.bucket,
        region: REGION,
        accessKeyId: env.AWS_ACCESS_KEY_ID as string,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY as string,
        ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
        ...(testEndpoint ? { endpointUrl: bucketBaseUrl(place.bucket, REGION, testEndpoint) } : {}),
      },
      onRequest: () => {},
    };
  };
  const token = (await outputOf("asking gh for its token", ["gh", "auth", "token"])).trim();

  /** The dataset's own conditions, as they are now. */
  const assertDeletable = async (): Promise<Standing> => {
    const standing = await readStanding(options);
    const why = whyNotDeletable(standing, true);
    if (why !== null || standing === null) throw new Refused(`${id}: ${why}`);
    const repo = standing.github_repo?.split("/")[1];
    if (!repo) throw new Error("the dataset's row names no repository");
    const dataset = await promotedDataset(await s3(), roots);
    if ((await recordedPlace(repo, token, dataset, roots)) === "staged") {
      if (!execute) {
        throw new Refused(
          `${id}: origin's git-annex branch names the staged place again. With --execute the public one is recorded there, and nothing is deleted in that run`,
        );
      }
      await recordPlace(repo, token, dataset, roots.destination);
      throw new Refused(
        `${id}: origin's git-annex branch named the staged place again. The public one is recorded there now; start this again`,
      );
    }
    return standing;
  };

  const finishedAt = finishedAtMs(await assertDeletable());
  console.log(
    `${id}: published, its promotion finished, and its clones are sent to ${roots.destination}`,
  );

  // First of all, so that whatever comes later is not in it.
  const versions = await listPrefixVersions(ctx, roots.source);
  if (versions.length === 0) {
    console.log(`Nothing is left under ${roots.source}: no version and no delete marker.`);
    return 0;
  }

  const groups = groupsOf(versions, await listStaged(await s3(), roots.source));
  const inPool: ForEachFile = async <T>(
    files: readonly ListedObject[],
    work: (file: ListedObject) => Promise<T>,
  ) => (await runPool([...files], IN_FLIGHT, work)) as T[];
  /** The files of a group that may not go, by the public files as they are now. */
  const problemsOf = async ({ files, after }: Group): Promise<Problem[]> => {
    const verdicts = await judgeStaged(await s3(), roots, finishedAt, files, after, inPool);
    return files.flatMap((file, i) => {
      const verdict = verdicts[i] as Verdict;
      return verdict === null ? [] : [{ key: file.key, because: verdict }];
    });
  };

  const problems: Problem[] = vanished(versions, groups);
  for (const group of groups) problems.push(...(await problemsOf(group)));
  if (problems.length > 0) {
    sayProblems(problems);
    throw new Refused(
      `${problems.length} staged file(s) have no public one that answers for them (section 13 of the runbook says how each is settled)`,
    );
  }

  const markers = versions.filter((v) => v.kind === "marker").length;
  const bytes = versions.reduce((sum, v) => sum + (v.size ?? 0), 0);
  const count = groups.reduce((sum, group) => sum + group.files.length, 0);
  console.log(
    `${count} staged file(s), each with a public one that answers for it. Under ${roots.source}: ${versions.length - markers} version(s), ${bytes} bytes, and ${markers} delete marker(s).`,
  );
  if (!execute) {
    console.log("Dry run: nothing was deleted. With --execute all of these are removed for good.");
    return 0;
  }

  // Once more: checking many files takes a while.
  await assertDeletable();
  const hidden = hiddenKeys(versions);
  let deleted = 0;
  const failed: string[] = [];
  for (const group of groups) {
    // And each file once more, right before its versions go: what is deleted here does not come back.
    const changed = await problemsOf(group);
    if (changed.length > 0) {
      sayProblems(changed);
      console.error(
        `STOPPED PARTWAY: the public files changed while this ran. ${deleted} version(s) and marker(s) were deleted, each file's while its public one answered for it, and nothing after them. Settle these (section 13 of the runbook), and start this again.`,
      );
      return EXIT.remainder;
    }
    for (const { key } of group.refs) assertPurgeable(roots.source, key, hidden);
    const words = await deleteVersions(ctx, group.refs, false, 1);
    failed.push(...words);
    deleted += group.refs.length - words.length;
    console.log(`  ${deleted} of ${versions.length}`);
  }
  if (failed.length > 0) {
    console.error(`Not deleted: ${formatWordCounts(countWords(failed))}`);
  }
  if (await hasAnyVersion(ctx, roots.source)) {
    console.error(
      `NOT DONE: a version or a delete marker is still under ${roots.source}. Start this again; it checks everything anew.`,
    );
    return EXIT.remainder;
  }
  console.log(`Done: nothing is left under ${roots.source}, no version and no delete marker.`);
  return 0;
}

/** The environment of the `aws` children: none of the operator's own endpoints, so that what is deleted is in the bucket that was checked. */
function awsEnvironment(testEndpoint: string | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("AWS_ENDPOINT_URL")) env[name] = value;
  }
  if (testEndpoint === undefined) env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = "true";
  return env;
}

/** The keys in the environment, or what `aws configure export-credentials` says, which has to be short-lived. */
function credentialSource(): CredentialSource {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = process.env;
  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) return cliCredentialSource();
  const env = {
    AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY,
    ...(AWS_SESSION_TOKEN ? { AWS_SESSION_TOKEN } : {}),
  };
  return { env: async () => env };
}

/** The seams of the tests: both or none, and both on loopback, so a test's run cannot reach the real ones. */
function testSeams(): { s3: string | undefined; problem: string | null } {
  const s3 = process.env.NEMAR_TEST_S3_ENDPOINT;
  const github = process.env.NEMAR_TEST_GITHUB_API;
  if (!s3 && !github) return { s3: undefined, problem: null };
  if (!s3 || !github || testEndpointProblem(s3) || testEndpointProblem(github)) {
    return {
      s3: undefined,
      problem:
        "NEMAR_TEST_S3_ENDPOINT and NEMAR_TEST_GITHUB_API are for the tests: both have to be http://127.0.0.1:<port>, or neither set",
    };
  }
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = github;
  return { s3, problem: null };
}

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch (err) {
    console.error(describeError(err));
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const [id, ...rest] = positionals;
  if (id === undefined || rest.length > 0 || !DATASET_ID.test(id)) {
    console.error(`One dataset id is needed.\n\n${HELP}`);
    return EXIT.usage;
  }
  const seams = testSeams();
  if (seams.problem) {
    console.error(seams.problem);
    return EXIT.usage;
  }
  const place = values.dev ? PLACES.dev : PLACES.production;
  console.log(
    `Staged copy of ${id} in ${seams.s3 ? "a test's stand-in for " : ""}${place.bucket}${values.execute ? "" : " (dry run)"}`,
  );
  installSignalCleanup("prepublish-purge");
  const tmp = await TempArea.create();
  try {
    await requireAwsCliVersion();
    const credentials = credentialSource();
    const aws = createAwsRunner({
      region: REGION,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      credentials,
      env: awsEnvironment(seams.s3),
      ...(seams.s3 ? { endpointUrl: seams.s3 } : {}),
    });
    const options = { id, place, execute: values.execute, testEndpoint: seams.s3 };
    return await purge(options, { aws, bucket: place.bucket, tmp }, credentials);
  } catch (err) {
    if (err instanceof Refused) {
      console.error(`Refused, and nothing was deleted. ${err.message}.`);
      return EXIT.refused;
    }
    console.error(`Stopped: ${describeError(err)}.`);
    return EXIT.failed;
  } finally {
    await tmp.dispose();
  }
}

const parse = () =>
  parseArgs({
    allowPositionals: true,
    options: {
      dev: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

if (import.meta.main) process.exit(await main());
