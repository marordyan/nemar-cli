/**
 * `nemar dataset update` sends its data files through the copy `nemar dataset push` makes, and
 * opens no pull request when that copy, or the push of the git-annex branch after it, failed.
 *
 * The real CLI entry point runs in a child with an environment built from nothing: the backend is
 * a local Bun.serve stand-in (the API URL override and an isolated NEMAR_CONFIG_DIR), GitHub's
 * `nemarDatasets` URLs are rewritten to local bare repositories and git may use the file protocol
 * only, and `gh` is a stub that writes every call to a log, so the log is what says whether a pull
 * request was asked for. The data remote `nemar-s3` points at the repository's local S3 stand-in:
 * git-annex reads it from the remote's own recorded host, and NEMAR's listing from
 * `NEMAR_TEST_S3_ENDPOINT` (never a real bucket). The dataset ids name nothing real.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { buildLargefilesExpression } from "../src/lib/git-annex/policy";
import { makeScratch } from "./helpers/annex-repo";
import { type IsolatedCli, type RecordedRequest, startIsolatedCli } from "./helpers/isolated-cli";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const VERSION = new TextDecoder()
  .decode(Bun.spawnSync(["git", "annex", "version", "--raw"]).stdout)
  .trim();
const GATED = Bun.spawnSync(["git", "annex", "verifyremote", "--help"], {
  stdout: "ignore",
  stderr: "ignore",
}).success;
console.log(
  `[dataset-update-copy-cli] git-annex ${VERSION}, gate ${GATED ? "present" : "absent: the not-vouched-for test is skipped, it needs git-annex 10.20261113 or later (the unverified-remote gate)"}`,
);

const REGION = "us-east-2";
const BUCKET = "nemar";
const KEY_FIRST = "ASIATESTUPDATE00001";
const KEY_RENEWED = "ASIATESTUPDATE00002";
const SECRET = "dummySecretAccessKeyForUpdateTest";

/** How the stand-in backend answers a dataset's upload-credentials request. */
type CredentialMode = "issue" | "refuse-403" | "fail-500";
const MODE: Record<string, CredentialMode> = {};
/** What the stand-in backend names as a dataset's prefix, when not `<id>/objects`. */
const NAMED_PREFIX: Record<string, string> = {};

const scratch = makeScratch("dataset-update-copy-cli");
let standin: S3Standin;
let cli: IsolatedCli;
let env: Record<string, string>;
let port: string;
const ghLog = join(scratch.root, "gh-calls.log");
const ghBody = join(scratch.root, "gh-last-body");

function credentialRequests(id: string): number {
  return cli.requests.filter(
    (r) => r.method === "POST" && r.path === `/datasets/${id}/upload-credentials`,
  ).length;
}

function credentialsAnswer(id: string, accessKeyId: string): Response {
  return Response.json({
    credentials: {
      access_key_id: accessKeyId,
      secret_access_key: SECRET,
      session_token: "dummy-session-token",
      expiration: new Date(Date.now() + 2 * 3600_000).toISOString(),
    },
    s3: { bucket: BUCKET, region: REGION, prefix: NAMED_PREFIX[id] ?? `${id}/objects` },
  });
}

function apiAnswer(req: RecordedRequest): Response {
  const match = /^\/datasets\/([a-z]{2}\d{6})(\/.*)?$/.exec(req.path);
  const id = match?.[1];
  if (!id || !MODE[id]) return Response.json({ error: "not stood in" }, { status: 404 });
  const rest = match?.[2] ?? "";
  if (req.method === "GET" && rest === "") {
    return Response.json({
      dataset: {
        dataset_id: id,
        name: "An update test dataset",
        github_repo: `nemarDatasets/${id}`,
        visibility: "private",
        status: "active",
      },
    });
  }
  if (req.method === "GET" && rest === "/versions") {
    return Response.json({ dataset_id: id, current_version: "v1.0.0", versions: [] });
  }
  if (req.method === "POST" && rest === "/download-credentials") {
    return credentialsAnswer(id, KEY_FIRST);
  }
  if (req.method === "POST" && rest === "/upload-credentials") {
    if (MODE[id] === "refuse-403") {
      return Response.json(
        { error: "You are not a collaborator with write access on this dataset" },
        { status: 403 },
      );
    }
    if (MODE[id] === "fail-500") {
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
    // The first request of a run gets one key, every renewal another, so a fault can be aimed
    // at the first lease alone.
    return credentialsAnswer(id, credentialRequests(id) === 1 ? KEY_FIRST : KEY_RENEWED);
  }
  return Response.json({ error: "not stood in" }, { status: 404 });
}

/** Run a command with the test's environment; throws on a non-zero exit. */
async function sh(cwd: string, args: string[], extra: Record<string, string> = {}) {
  const p = spawn(args, { cwd, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** The CLI, in `cwd`. */
async function nemar(cwd: string, args: string[]) {
  const p = spawn(["bun", "run", cli.entry, ...args], {
    cwd,
    env: cli.env(env) as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, log: `${stdout}\n${stderr}` };
}

/** The `gh pr create` calls the stub has recorded. */
function prCreates(): string[] {
  if (!existsSync(ghLog)) return [];
  return readFileSync(ghLog, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("pr create"));
}

beforeAll(() => {
  standin = startS3Standin({ region: REGION });
  port = new URL(standin.url).port;
  cli = startIsolatedCli(apiAnswer);
  const home = join(scratch.root, "home");
  const bin = join(scratch.root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(scratch.root, "tmp"), { recursive: true });
  mkdirSync(join(scratch.root, "gh"), { recursive: true });
  // Every call is logged, and the `--body` of the last `pr create` is kept byte for byte; `pr
  // create` answers with a pull request URL, anything else (the prerequisite check) with a version.
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${ghLog}'`,
      'if [ "$1" = pr ]; then',
      "  while [ $# -gt 0 ]; do",
      `    if [ "$1" = --body ]; then printf '%s' "$2" > '${ghBody}'; fi`,
      "    shift",
      "  done",
      "  echo 'https://github.com/nemarDatasets/standin/pull/1'",
      "  exit 0",
      "fi",
      "echo 'gh version 2.80.0 (stand-in)'",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "gh"), 0o755);
  // `nemar` as a person types it, for the command a stopped update prints.
  writeFileSync(join(bin, "nemar"), `#!/bin/sh\nexec bun run '${cli.entry}' "$@"\n`);
  chmodSync(join(bin, "nemar"), 0o755);
  const dir = cli.env().NEMAR_CONFIG_DIR as string;
  const apiUrl = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).accounts.root
    .apiUrl as string;
  env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: join(scratch.root, "tmp"),
    GIT_AUTHOR_NAME: "NEMAR Test",
    GIT_AUTHOR_EMAIL: "test@nemar.test",
    GIT_COMMITTER_NAME: "NEMAR Test",
    GIT_COMMITTER_EMAIL: "test@nemar.test",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${join(scratch.root, "gh")}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/nemarDatasets/",
    // git-annex refuses a loopback endpoint unless told otherwise; the stand-in is loopback.
    GIT_CONFIG_KEY_1: "annex.security.allowed-ip-addresses",
    GIT_CONFIG_VALUE_1: "127.0.0.1",
    AWS_ENDPOINT_URL_S3: standin.url,
    NEMAR_TEST_S3_ENDPOINT: standin.url,
    AWS_EC2_METADATA_DISABLED: "true",
    [API_URL_OVERRIDE_ENV]: apiUrl,
  };
});

afterAll(() => {
  standin?.stop();
  cli?.stop();
  scratch.cleanup();
});

/**
 * A published dataset in its bare repository under the rewritten `nemarDatasets` URL, with NEMAR's
 * largefiles rule, then a clone of it made by `nemar dataset clone`: with `nemar-s3` at the
 * stand-in holding its one recording, or with no S3 remote (a dataset from before it had one).
 */
async function publishedClone(
  id: string,
  mode: CredentialMode,
  remotes: "nemar-s3" | "none" = "nemar-s3",
  options: { recordedBucket?: string; recordedPrefix?: string; cloneName?: string } = {},
) {
  MODE[id] = mode;
  const dummy = { AWS_ACCESS_KEY_ID: KEY_FIRST, AWS_SECRET_ACCESS_KEY: SECRET };
  const work = join(scratch.root, `upstream-${id}`);
  mkdirSync(work, { recursive: true });
  await sh(work, ["git", "init", "-q", "-b", "main"]);
  await sh(work, ["git", "annex", "init", "-q", "upstream"]);
  await sh(work, [
    "git",
    "annex",
    "config",
    "--set",
    "annex.largefiles",
    buildLargefilesExpression(),
  ]);
  writeFileSync(
    join(work, "dataset_description.json"),
    `${JSON.stringify({ Name: "An update test dataset", BIDSVersion: "1.9.0", Version: "1.0.0" })}\n`,
  );
  mkdirSync(join(work, "sub-01", "eeg"), { recursive: true });
  // Without a remote there is nowhere to keep a recording, so that dataset has none yet.
  if (remotes === "none") writeFileSync(join(work, "sub-01/eeg/README"), "recordings follow\n");
  else writeFileSync(join(work, "sub-01/eeg/sub-01_task-rest_eeg.edf"), "recording one bytes\n");
  await sh(work, ["git", "add", "."]);
  await sh(work, ["git", "commit", "-q", "-m", "snapshot 1.0.0"]);
  if (remotes === "nemar-s3") {
    await initS3Remote(work, id, options.recordedBucket ?? BUCKET, dummy, options.recordedPrefix);
    await sh(work, ["git", "annex", "copy", "--to", "nemar-s3", "."], dummy);
  }
  const bare = join(scratch.root, "gh", `${id}.git`);
  await sh(scratch.root, ["git", "init", "-q", "--bare", "-b", "main", bare]);
  await sh(work, ["git", "push", "-q", bare, "main", "git-annex"]);
  const out = join(scratch.root, options.cloneName ?? `clone-${id}`);
  const cloned = await nemar(scratch.root, ["dataset", "clone", id, "-o", out]);
  expect(cloned.code, cloned.log).toBe(0);
  return { bare, out };
}

/** nemar-s3 at the stand-in in `bucket`, under the dataset's prefix, enabled in every clone. */
async function initS3Remote(
  work: string,
  id: string,
  bucket: string,
  dummy: Record<string, string>,
  prefix = `${id}/objects/`,
) {
  await sh(
    work,
    [
      "git",
      "annex",
      "initremote",
      "nemar-s3",
      "type=S3",
      "encryption=none",
      `bucket=${bucket}`,
      `fileprefix=${prefix}`,
      `datacenter=${REGION}`,
      "signature=v4",
      "autoenable=true",
      "protocol=http",
      "partsize=1GiB",
      `publicurl=https://${bucket}.s3.${REGION}.amazonaws.com`,
      "host=127.0.0.1",
      `port=${port}`,
      "requeststyle=path",
    ],
    dummy,
  );
}

/** New recordings in the clone's existing folder, so `git status` names each one. */
function addRecordings(out: string, count: number, tag = "new"): Record<string, number> {
  const files: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    const path = `sub-01/eeg/sub-01_task-${tag}${String(i).padStart(3, "0")}_eeg.edf`;
    const content = `recording ${tag} ${i} `.padEnd(100 + i, "x");
    writeFileSync(join(out, path), content);
    files[path] = content.length;
  }
  return files;
}

const BRANCH = "update/add-recordings";
const TITLE = "Add task recordings";
const DESCRIPTION = "Adds the first subject's recordings of the new tasks.";

function update(out: string) {
  return nemar(out, [
    "dataset",
    "update",
    "--branch",
    BRANCH,
    "-m",
    TITLE,
    "--description",
    DESCRIPTION,
    "--yes",
  ]);
}

/** A ref of the bare origin, or null when it has none. */
async function originRef(bare: string, ref: string): Promise<string | null> {
  const p = spawn(["git", "--git-dir", bare, "rev-parse", "--verify", "--quiet", ref], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return code === 0 ? stdout.trim() : null;
}

/** Each file's object at the stand-in, by its annex key, has the file's size. */
async function expectAtStandinWithSize(id: string, out: string, files: Record<string, number>) {
  for (const [path, size] of Object.entries(files)) {
    const key = await sh(out, ["git", "annex", "lookupkey", path]);
    expect(key, path).toContain(`-s${size}--`);
    expect(standin.current(BUCKET, `${id}/objects/${key}`)?.data.length, path).toBe(size);
  }
}

/** What git-annex has cached under `.git/annex/creds` in the clone. */
function cachedCredentials(out: string): string[] {
  const dir = join(out, ".git", "annex", "creds");
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** The S3 requests the stand-in has seen that send, list or check an object. */
function s3Traffic(): number {
  return (
    standin.opCount("PutObject") +
    standin.opCount("CreateMultipartUpload") +
    standin.opCount("ListObjectsV2") +
    standin.opCount("HeadObject")
  );
}

describe(`nemar dataset update copies like nemar dataset push, on git-annex ${VERSION}`, () => {
  test("the environment reaches no real host", () => {
    expect(env[API_URL_OVERRIDE_ENV]).toStartWith("http://localhost:");
    expect(env.NEMAR_TEST_S3_ENDPOINT).toStartWith("http://127.0.0.1:");
    const r = Bun.spawnSync(["git", "ls-remote", "https://github.com/nemarOrg/no-such-repo.git"], {
      env,
    });
    expect(r.exitCode).not.toBe(0);
  });

  test("the clean path: every new key at the remote at its size, then the pull request", async () => {
    const id = "nm099910";
    const { bare, out } = await publishedClone(id, "issue");
    const files = addRecordings(out, 2);
    const prsBefore = prCreates().length;
    const r = await update(out);
    expect(r.code, r.log).toBe(0);
    // The stand-in's lease runs two hours, said as the push action says it.
    expect(r.log).toContain("Upload credentials received (expires in 2 h)");
    expect(r.log).toContain("size-checked against a listing of the remote");
    expect(r.log).toContain("Created pull request");
    expect(prCreates()).toHaveLength(prsBefore + 1);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBe(
      await sh(out, ["git", "rev-parse", "HEAD"]),
    );
    await expectAtStandinWithSize(id, out, files);
  }, 240_000);

  test("credentials refused (403): no S3 request, and the pull request is opened without data", async () => {
    const id = "nm099911";
    const { bare, out } = await publishedClone(id, "refuse-403");
    addRecordings(out, 1);
    const prsBefore = prCreates().length;
    const trafficBefore = s3Traffic();
    const r = await update(out);
    expect(r.code, r.log).toBe(0);
    expect(r.log).toContain(
      "Data files will not be uploaded; the pull request is opened without them.",
    );
    expect(s3Traffic()).toBe(trafficBefore);
    expect(prCreates()).toHaveLength(prsBefore + 1);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).not.toBeNull();
  }, 240_000);

  test("credentials fail (500): exit 1 before any change, no branch on origin, no pull request", async () => {
    const id = "nm099912";
    const { bare, out } = await publishedClone(id, "fail-500");
    addRecordings(out, 1);
    const head = await sh(out, ["git", "rev-parse", "HEAD"]);
    const prsBefore = prCreates().length;
    const trafficBefore = s3Traffic();
    const r = await update(out);
    // The gh stub's log: no pull request was asked for.
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("The upload credentials could not be obtained.");
    expect(r.log).toContain("No commit was made, and nothing was sent to S3 or pushed to GitHub.");
    expect(r.log).toContain("run 'nemar dataset update' again");
    expect(s3Traffic()).toBe(trafficBefore);
    expect(await sh(out, ["git", "rev-parse", "HEAD"])).toBe(head);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();
  }, 240_000);

  test("a clone with no S3 remote, credentials fail (500): exit 1, no pull request, and running update again succeeds", async () => {
    const id = "nm099916";
    const { bare, out } = await publishedClone(id, "fail-500", "none");
    const files = addRecordings(out, 1);
    const head = await sh(out, ["git", "rev-parse", "HEAD"]);
    const prsBefore = prCreates().length;
    const r = await update(out);
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("run 'nemar dataset update' again");
    expect(await sh(out, ["git", "rev-parse", "HEAD"])).toBe(head);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();

    // The backend answers again: the same command sets up nemar-s3, sends the data and opens the PR.
    MODE[id] = "issue";
    const again = await update(out);
    expect(again.code, again.log).toBe(0);
    expect(again.log).toContain("S3 remote configured");
    expect(prCreates()).toHaveLength(prsBefore + 1);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBe(
      await sh(out, ["git", "rev-parse", "HEAD"]),
    );
    await expectAtStandinWithSize(id, out, files);
    expect(cachedCredentials(out)).toEqual([]);
  }, 240_000);

  test("a clone with no S3 remote whose remote cannot be set up: exit 1 before any change, no pull request", async () => {
    const id = "nm099917";
    const { bare, out } = await publishedClone(id, "issue", "none");
    addRecordings(out, 1);
    const head = await sh(out, ["git", "rev-parse", "HEAD"]);
    const prsBefore = prCreates().length;
    // The stand-in refuses every write, so git-annex cannot set the remote up.
    standin.inject("PutObject", { status: 403, code: "AccessDenied" });
    let r: Awaited<ReturnType<typeof update>>;
    try {
      r = await update(out);
    } finally {
      standin.clearFaults();
    }
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("Failed to configure S3 remote");
    expect(r.log).toContain("nemar-s3 could not be set up, so the data files have no remote.");
    // This stop, not the later guard for a clone with no usable remote.
    expect(r.log).not.toContain("no usable S3 remote");
    expect(r.log).toContain("No commit was made, and nothing was sent to S3 or pushed to GitHub.");
    expect(await sh(out, ["git", "rev-parse", "HEAD"])).toBe(head);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();
    expect(cachedCredentials(out)).toEqual([]);
  }, 240_000);

  test("a stop after nemar-s3 was set up and before the copy leaves no cached credentials", async () => {
    const id = "nm099919";
    const { out } = await publishedClone(id, "issue", "none");
    addRecordings(out, 1);
    // The commit is refused, after the remote was configured with the issued credentials.
    const hook = join(out, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'test hook: commit refused' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const prsBefore = prCreates().length;
    const r = await update(out);
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("S3 remote configured");
    expect(r.log).toContain("Commit failed");
    expect(cachedCredentials(out)).toEqual([]);
  }, 240_000);

  test("a copy that fails on one file: exit 1, no branch on origin, no pull request; the finish it names works", async () => {
    const id = "nm099913";
    // A space and a quote in the clone's path, so the printed command must quote the paths it reads.
    const { bare, out } = await publishedClone(id, "issue", "nemar-s3", {
      cloneName: `clone ${id} o'q`,
    });
    const files = addRecordings(out, 2);
    const prsBefore = prCreates().length;
    // The first new object goes through, the second is refused (and git-annex's own retry of it).
    standin.inject("PutObject", { status: 403, code: "AccessDenied", after: 1 });
    let r: Awaited<ReturnType<typeof update>>;
    try {
      r = await update(out);
    } finally {
      standin.clearFaults();
    }
    // The gh stub's log: no pull request was asked for.
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("S3 push failed");
    expect(r.log).toContain("Nothing was pushed to GitHub.");
    expect(r.log).toContain(`The update is committed on branch ${BRANCH}`);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();

    // The copy cleared what it cached, stopped or not.
    expect(cachedCredentials(out)).toEqual([]);

    // Running the update again finds nothing to do; the command the message prints finishes it,
    // run exactly as printed, through a shell.
    const again = await update(out);
    expect(again.log).toContain("No changes detected.");
    const printed = /^ {4}(nemar dataset push --pr .+)$/m.exec(r.log)?.[1] as string;
    expect(printed, r.log).toBeDefined();
    expect(printed).toContain(join(out, ".git", "nemar-update-pr-body").replaceAll("'", `'\\''`));
    const body = readFileSync(join(out, ".git", "nemar-update-pr-body"), "utf8");
    expect(body.startsWith(DESCRIPTION)).toBe(true);
    // A path in a code span: pasted inside double quotes, it would be run as a command.
    expect(body).toContain("`sub-01/eeg/sub-01_task-new000_eeg.edf`");
    const p = spawn(["sh", "-c", printed], {
      cwd: out,
      env: cli.env(env) as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(prCreates()).toHaveLength(prsBefore + 1);
    expect(readFileSync(ghBody, "utf8")).toBe(body);
    expect(readFileSync(ghLog, "utf8")).toContain(`--title ${TITLE} (v1.0.1)`);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBe(
      await sh(out, ["git", "rev-parse", "HEAD"]),
    );
    await expectAtStandinWithSize(id, out, files);
  }, 240_000);

  test("a copy that needs new credentials between two batches completes on the second lease", async () => {
    const id = "nm099914";
    const { bare, out } = await publishedClone(id, "issue");
    // One more file than a batch holds, so the copy runs in two batches.
    const files = addRecordings(out, 201, "b");
    const prsBefore = prCreates().length;
    const putsBefore = standin.calls("PutObject").length;
    // The first lease sends the first batch, then S3 calls it expired.
    standin.inject("PutObject", {
      status: 400,
      code: "ExpiredToken",
      keyId: KEY_FIRST,
      after: 200,
    });
    let r: Awaited<ReturnType<typeof update>>;
    try {
      r = await update(out);
    } finally {
      standin.clearFaults();
    }
    expect(r.code, r.log).toBe(0);
    expect(r.log).toContain("Renewed upload credentials (expired during copy");
    expect(r.log).toContain("(1 credential renewal(s))");
    expect(credentialRequests(id)).toBe(2);
    // The first batch went out whole on the first lease, the rest on the renewed one.
    const sent = standin
      .calls("PutObject")
      .slice(putsBefore)
      .filter((c) => c.key.startsWith(`${id}/objects/`) && c.status === 200);
    expect(sent.filter((c) => c.keyId === KEY_FIRST)).toHaveLength(200);
    expect(sent.filter((c) => c.keyId === KEY_RENEWED)).toHaveLength(1);
    expect(prCreates()).toHaveLength(prsBefore + 1);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).not.toBeNull();
    await expectAtStandinWithSize(id, out, files);
  }, 300_000);

  test("the git-annex branch refused: exit 1, no pull request", async () => {
    const id = "nm099915";
    const { bare, out } = await publishedClone(id, "issue");
    addRecordings(out, 1);
    const hook = join(bare, "hooks", "update");
    writeFileSync(
      hook,
      '#!/bin/sh\nif [ "$1" = refs/heads/git-annex ]; then echo "test hook: git-annex refused" >&2; exit 1; fi\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const annexBefore = await originRef(bare, "refs/heads/git-annex");
    const prsBefore = prCreates().length;
    const r = await update(out);
    // The gh stub's log: no pull request was asked for.
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("Branch pushed, but the git-annex branch was not");
    expect(r.log).toContain("The S3 copies are not recorded on GitHub yet");
    expect(await originRef(bare, "refs/heads/git-annex")).toBe(annexBefore);
  }, 240_000);

  test("the branch refused by origin after the copy: exit 1, no pull request, and the finishing command", async () => {
    const id = "nm099920";
    const { bare, out } = await publishedClone(id, "issue");
    const files = addRecordings(out, 1);
    const hook = join(bare, "hooks", "pre-receive");
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/update/*) echo "test hook: update branches refused" >&2; exit 1;; esac; done\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const prsBefore = prCreates().length;
    const r = await update(out);
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("Push failed");
    expect(r.log).toContain("The branch was not pushed to GitHub.");
    expect(r.log).toMatch(
      /^ {4}nemar dataset push --pr -t "\$\(cat '[^']+\/nemar-update-pr-title'\)" -b "\$\(cat '[^']+\/nemar-update-pr-body'\)"$/m,
    );
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();
    // The copy ran first, as in every update that holds credentials.
    await expectAtStandinWithSize(id, out, files);
  }, 240_000);

  test.skipIf(!GATED)(
    "nemar-s3, not vouched for yet, records another bucket than the backend names: exit 1 before any commit (needs the gate)",
    async () => {
      const id = "nm099921";
      const { bare, out } = await publishedClone(id, "issue", "nemar-s3", {
        recordedBucket: "elsewhere",
      });
      addRecordings(out, 1);
      const head = await sh(out, ["git", "rev-parse", "HEAD"]);
      const prsBefore = prCreates().length;
      const putsBefore = standin.opCount("PutObject");
      const r = await update(out);
      expect(prCreates(), r.log).toHaveLength(prsBefore);
      expect(r.code, r.log).toBe(1);
      expect(r.log).toContain("bucket is elsewhere, expected nemar");
      expect(r.log).toContain(
        "The data remote does not store where NEMAR lists this dataset's objects.",
      );
      expect(r.log).toContain(
        "No commit was made, and nothing was sent to S3 or pushed to GitHub.",
      );
      expect(await sh(out, ["git", "rev-parse", "HEAD"])).toBe(head);
      expect(standin.opCount("PutObject")).toBe(putsBefore);
      expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();
    },
    240_000,
  );

  test("nemar-s3 records another prefix than the backend names: exit 1 before any commit, on every git-annex", async () => {
    const id = "nm099924";
    const { bare, out } = await publishedClone(id, "issue", "nemar-s3", {
      recordedPrefix: "nm099900/objects/",
    });
    // Vouched for by hand, where git-annex has the gate, so only the place check can refuse it.
    if (GATED) {
      const asked = Bun.spawnSync(["git", "annex", "verifyremote", "nemar-s3"], { cwd: out, env });
      const nonce = /--safe (\d+)/.exec(`${asked.stdout}\n${asked.stderr}`)?.[1];
      expect(nonce, `${asked.stdout}${asked.stderr}`).toBeDefined();
      await sh(out, ["git", "annex", "verifyremote", "nemar-s3", "--safe", nonce as string]);
    }
    addRecordings(out, 1);
    const head = await sh(out, ["git", "rev-parse", "HEAD"]);
    const prsBefore = prCreates().length;
    const putsBefore = standin.opCount("PutObject");
    const r = await update(out);
    expect(prCreates(), r.log).toHaveLength(prsBefore);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain(`nothing shows that the listing of s3://${BUCKET}/${id}/objects/`);
    expect(r.log).toContain(
      "The data remote does not store where NEMAR lists this dataset's objects.",
    );
    expect(r.log).toContain("No commit was made, and nothing was sent to S3 or pushed to GitHub.");
    expect(await sh(out, ["git", "rev-parse", "HEAD"])).toBe(head);
    expect(standin.opCount("PutObject")).toBe(putsBefore);
    expect(await originRef(bare, `refs/heads/${BRANCH}`)).toBeNull();
  }, 240_000);
});

/**
 * The CLI uses the prefix the backend answers with and builds none of its own (ADR 0194). Each
 * dataset here is private and stored under `prepublish/`.
 */
describe(`a dataset the backend stores under prepublish/, on git-annex ${VERSION}`, () => {
  const own = (id: string) => `prepublish/${id}/objects/`;
  const recorded = async (id: string, out: string) => {
    const log = await sh(out, ["git", "show", "git-annex:remote.log"]);
    return [...log.matchAll(/ fileprefix=(\S+)/g)].map((m) => m[1]).filter((p) => p !== own(id));
  };
  /** Writes and listings since `from`; `outside` are those not under the dataset's own prefix. */
  const traffic = (id: string, from: number) => {
    const seen = standin.log
      .slice(from)
      .filter((e) => e.op === "PutObject" || e.op === "ListObjectsV2");
    return { seen, outside: seen.filter((e) => !e.key.startsWith(own(id))).map((e) => e.key) };
  };

  // MUTATION: `${datasetId}/objects` instead of `updateCreds.s3.prefix` at either use.
  test.each([
    ["set up by the update", "nm099930", "none"],
    ["recorded in the clone", "nm099931", "nemar-s3"],
  ] as const)(
    "update, with nemar-s3 %s",
    async (_name, id, remotes) => {
      NAMED_PREFIX[id] = `prepublish/${id}/objects`;
      const { out } = await publishedClone(id, "issue", remotes, { recordedPrefix: own(id) });
      // The server writes a staged prefix's marker before it answers credentials for it. Origin has a
      // git-annex branch that names no nemar-s3, as a deposit with no data file leaves it.
      const uuid = crypto.randomUUID();
      if (remotes === "none") {
        standin.putObject("nemar", `${own(id)}annex-uuid`, new TextEncoder().encode(uuid));
      }
      addRecordings(out, 2);
      const prsBefore = prCreates().length;
      const from = standin.log.length;
      const r = await update(out);
      expect(r.code, r.log).toBe(0);
      if (remotes === "none") {
        expect(await sh(out, ["git", "config", "remote.nemar-s3.annex-uuid"])).toBe(uuid);
      }
      expect(prCreates()).toHaveLength(prsBefore + 1);
      const { seen, outside } = traffic(id, from);
      expect(seen.filter((e) => e.op === "PutObject").length).toBeGreaterThanOrEqual(2);
      expect(seen.some((e) => e.op === "ListObjectsV2")).toBe(true);
      expect(outside).toEqual([]);
      expect(await sh(out, ["git", "show", "git-annex:remote.log"])).toContain(
        ` fileprefix=${own(id)} `,
      );
      expect(await recorded(id, out)).toEqual([]);
    },
    240_000,
  );

  // git-annex goes by the line with the latest date, and dates a new one a second after the line before it
  // when the clock is not later. `dataset clone` enables the remote and so writes such a line, which can be
  // ahead of the clock, and of the move's. The dates are therefore given here, relative to the clone's own.
  // MUTATION: `takeOriginsPlace` answering false fails the first two.
  test.each([
    ["before", "nm099939", -600],
    ["at the same second as", "nm099938", 0],
    ["after", "nm099937", 600],
  ])(
    "a clone from before the dataset moved takes the new place from origin, once it is there: moved %s the clone's own record",
    async (_when, id, seconds) => {
      const { bare, out } = await publishedClone(id, "issue", "nemar-s3", {
        recordedPrefix: own(id),
      });
      // The dataset is now at `<id>/objects`, with its objects, and origin does not say so yet.
      for (const key of standin.keys(BUCKET, own(id))) {
        const data = standin.current(BUCKET, key)?.data as Uint8Array;
        standin.putObject(BUCKET, key.replace("prepublish/", ""), data);
      }
      const credentials = { AWS_ACCESS_KEY_ID: KEY_FIRST, AWS_SECRET_ACCESS_KEY: SECRET };
      const date = async (repo: string) => {
        const log = await sh(repo, ["git", "show", "git-annex:remote.log"]);
        const dates = [...log.matchAll(/ timestamp=([\d.]+)s/g)].map((m) => Number(m[1]));
        return Math.max(...dates);
      };
      // Far enough ahead that either order of the two is possible.
      const clonesDate = (await date(out)) + 3600;
      await sh(out, ["git", "annex", "enableremote", "nemar-s3"], {
        ...credentials,
        GIT_ANNEX_VECTOR_CLOCK: String(clonesDate),
      });
      expect(await date(out)).toBe(clonesDate);

      const files = addRecordings(out, 1);
      const head = await sh(out, ["git", "rev-parse", "HEAD"]);
      const early = await update(out);
      expect(early.code, early.log).toBe(1);
      expect(early.log).toContain("No commit was made");
      expect(early.log).toContain("The git-annex branch at origin was fetched");
      expect(await sh(out, ["git", "rev-parse", "HEAD"])).toBe(head);

      const mover = join(scratch.root, `mover-${id}`);
      await sh(scratch.root, ["git", "clone", "-q", bare, mover]);
      await sh(mover, ["git", "annex", "init", "-q", "mover"]);
      await sh(mover, ["git", "annex", "enableremote", "nemar-s3", `fileprefix=${id}/objects/`], {
        ...credentials,
        GIT_ANNEX_VECTOR_CLOCK: String(clonesDate + seconds),
      });
      expect(await date(mover)).toBe(clonesDate + seconds);
      await sh(mover, ["git", "push", "-q", "--no-verify", "origin", "git-annex"]);
      const r = await update(out);
      expect(r.code, r.log).toBe(0);
      await expectAtStandinWithSize(id, out, files);
    },
    240_000,
  );

  // Only a git-annex with the gate asks NEMAR to accept the remote before a get.
  // MUTATION: `${id}/objects` instead of the answer's prefix, for `objectsPrefix`.
  test.skipIf(!GATED).each([
    ["download", "nm099932"],
    ["get", "nm099933"],
  ])(
    "%s accepts nemar-s3 at that prefix, and the data arrives",
    async (command, id) => {
      NAMED_PREFIX[id] = `prepublish/${id}/objects`;
      const { out: clone } = await publishedClone(id, "issue", "nemar-s3", {
        recordedPrefix: own(id),
      });
      const out = command === "get" ? clone : join(scratch.root, `download-${id}`);
      const r =
        command === "get"
          ? await nemar(clone, ["dataset", "get"])
          : await nemar(scratch.root, ["dataset", "download", id, "-o", out]);
      expect(r.code, r.log).toBe(0);
      expect(readFileSync(join(out, "sub-01/eeg/sub-01_task-rest_eeg.edf"), "utf8")).toBe(
        "recording one bytes\n",
      );
      expect(await sh(out, ["git", "config", "remote.nemar-s3.annex-verified"])).toBe("verified");
    },
    240_000,
  );

  // Signing in or trying again does not change such an answer.
  test.each([
    ["download", "nm099934"],
    ["get", "nm099935"],
  ])(
    "%s stops on another dataset's prefix, and does not say to sign in",
    async (command, id) => {
      const { out: clone } = await publishedClone(id, "issue");
      NAMED_PREFIX[id] = "nm099900/objects";
      const r =
        command === "get"
          ? await nemar(clone, ["dataset", "get"])
          : await nemar(scratch.root, [
              "dataset",
              "download",
              id,
              "-o",
              join(scratch.root, `download-${id}`),
            ]);
      expect(r.code, r.log).toBe(1);
      expect(r.log).toContain("which is not this dataset's storage. Update the NEMAR CLI (");
      expect(r.log).toContain(`write to support@nemar.org about ${id}`);
      expect(r.log).not.toContain("nemar auth login");
    },
    240_000,
  );
});
