/**
 * `nemar dataset push` end to end, and the `pushToGitHub` contract it relies on (#2141).
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 *
 * Real git and git-annex: the dataset is an unlocked adjusted-branch repository built by the
 * production init path, `origin` is a local bare repository, and the data remote is a real S3
 * special remote named nemar-s3 whose host is the repository's local S3 stand-in (the push lists
 * the dataset's prefix there for its size check, #1934). The CLI runs as a subprocess
 * (`bun run src/index.ts dataset push`) with an environment built from nothing and an isolated
 * NEMAR_CONFIG_DIR whose account points at a local stand-in API (test/helpers/isolated-cli.ts);
 * nothing reaches NEMAR, S3 or GitHub.
 *
 * The bare remote is named `zz<n>.git`, so the dataset id the command reads from the
 * origin URL has a prefix no real dataset has, and the stand-in is the one backend it can ask.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { spawn } from "bun";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { pushToGitHub } from "../src/lib/git-annex/clone-push";
import { gitAnnexAdd } from "../src/lib/git-annex/init";
import { S3_REMOTE_NAME } from "../src/lib/upload/transfer";
import { makeScratch, newDatasetRepo, run, writeFile } from "./helpers/annex-repo";
import {
  type IsolatedCli,
  type RecordedRequest,
  startIsolatedCli,
  stripAnsi,
} from "./helpers/isolated-cli";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

setDefaultTimeout(180_000);
const scratch = makeScratch("nemar-push-cli");
let bareCounter = 0;

const REGION = "us-east-2";
const BUCKET = "standin";
const DUMMY_AWS = {
  AWS_ACCESS_KEY_ID: "standin-not-a-key",
  AWS_SECRET_ACCESS_KEY: "standin-not-a-secret",
};
let standin: S3Standin;

/** When set, the stand-in API answers upload credentials 500, so the push may use the environment's. */
let refuseCredentials = false;

/** What the stand-in API answers upload credentials with, when it is a refusal of its own. */
let uploadRefusal: { status: number; body: Record<string, unknown> } | null = null;

/** The dataset's recorded location, as the download answer says it; undefined leaves it out. */
let storageLocation: string | undefined = "public";

/** Whether the dataset is public, which needs no download credentials: a 400 that still says the place. */
let isPublic = false;

/** Whether the server knows the question of an upload with other keys (`for_upload`), and says yes. */
let saysAcceptsUploads = true;

/** What the stand-in API answers download credentials with, when it is a refusal of its own. */
let downloadRefusal: { status: number; body: Record<string, unknown> } | null = null;

/** What the stand-in API names as the dataset's prefix, when not `<id>/objects`. */
let answeredS3: Record<string, string> | null = null;

/** Whether the stand-in API answers download credentials, whose prefix confirms a place. */
let answerDownload = false;

/** What each upload-credentials request is answered, in turn, before the usual answer. */
const uploadAnswers: Array<{ minutes: number; prefix?: string }> = [];

/** The stand-in API: upload credentials for any dataset; everything else is a 500. */
function answer(req: RecordedRequest): Response {
  const [, id, kind] = /^\/datasets\/([^/]+)\/(upload|download)-credentials$/.exec(req.path) ?? [];
  const served = kind === "upload" ? !refuseCredentials : answerDownload;
  if (kind === "upload" && uploadRefusal) {
    return Response.json(uploadRefusal.body, { status: uploadRefusal.status });
  }
  if (kind === "download" && downloadRefusal) {
    return Response.json(downloadRefusal.body, { status: downloadRefusal.status });
  }
  if (req.method === "POST" && id && served) {
    const next = kind === "upload" ? uploadAnswers.shift() : undefined;
    const located = kind === "download" ? { storage_location: storageLocation } : {};
    if (kind === "download" && isPublic) {
      return Response.json(
        {
          error: "Public datasets do not require download credentials",
          code: "dataset_public",
          ...located,
          s3: { bucket: BUCKET, region: REGION, prefix: `${id}/objects`, ...answeredS3 },
        },
        { status: 400 },
      );
    }
    // Said only when asked for, as the server does.
    const accepts =
      kind === "download" && saysAcceptsUploads && req.body?.for_upload === true
        ? { accepts_uploads: true }
        : {};
    return Response.json({
      ...located,
      ...accepts,
      credentials: {
        access_key_id: DUMMY_AWS.AWS_ACCESS_KEY_ID,
        secret_access_key: DUMMY_AWS.AWS_SECRET_ACCESS_KEY,
        session_token: "standin-not-a-token",
        expiration: new Date(Date.now() + (next?.minutes ?? 120) * 60 * 1000).toISOString(),
      },
      s3: {
        bucket: BUCKET,
        region: REGION,
        prefix: next?.prefix ?? `${id}/objects`,
        ...answeredS3,
      },
    });
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
}

let cli: IsolatedCli;
beforeAll(async () => {
  if ((await run(["git", "annex", "version"])).exitCode !== 0) {
    throw new Error("git-annex is required for this test file");
  }
  cli = startIsolatedCli(answer);
  standin = startS3Standin({ region: REGION });
});
afterAll(() => {
  cli?.stop();
  standin?.stop();
  scratch.cleanup();
});

async function must(cmd: string[], cwd?: string): Promise<string> {
  const r = await run(cmd, cwd);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A bare origin whose name gives the command a dataset id no real dataset has. */
async function bareOrigin(): Promise<string> {
  bareCounter += 1;
  const bare = join(scratch.root, `zz${String(bareCounter).padStart(6, "0")}.git`);
  mkdirSync(bare);
  await must(["git", "init", "-q", "--bare", "-b", "main"], bare);
  return bare;
}

/** The server refuses refs/heads/git-annex, and only that ref, as a hook or a rule would. */
function refuseAnnexBranch(bare: string): void {
  const hook = join(bare, "hooks", "update");
  writeFileSync(
    hook,
    '#!/bin/sh\nif [ "$1" = refs/heads/git-annex ]; then echo "test hook: git-annex refused" >&2; exit 1; fi\nexit 0\n',
  );
  chmodSync(hook, 0o755);
}

async function refOid(bare: string, ref: string): Promise<string | null> {
  const r = await run(["git", "--git-dir", bare, "rev-parse", "--verify", "--quiet", ref]);
  return r.exitCode === 0 ? r.stdout.trim() : null;
}

/** A dataset with annexed data on its adjusted branch and `origin` set to a fresh bare repo. */
async function dataset(name: string, files: string[]): Promise<{ repo: string; bare: string }> {
  const repo = await newDatasetRepo(scratch.root, name);
  writeFile(repo, "README.md", "readme\n");
  for (const p of files) writeFile(repo, p, `${p}:`.padEnd(4000, "z"));
  const added = await gitAnnexAdd(repo, files);
  if (!added.success) throw new Error(added.error);
  await must(["git", "add", "README.md"], repo);
  await must(["git", "commit", "-qm", "data"], repo);
  const bare = await bareOrigin();
  await must(["git", "remote", "add", "origin", bare], repo);
  return { repo, bare };
}

/**
 * Register the data remote: a real S3 special remote at the local stand-in, under the prefix the
 * backend names for the dataset id the command reads from `origin` (the bare repository's name).
 * git-annex refuses a loopback host unless the repository allows it.
 */
async function dataRemote(repo: string, bare: string, fileprefix?: string): Promise<string> {
  const id = basename(bare, ".git");
  await must(["git", "config", "annex.security.allowed-ip-addresses", "127.0.0.1"], repo);
  const init = await run(
    [
      "git",
      "annex",
      "initremote",
      S3_REMOTE_NAME,
      "type=S3",
      "encryption=none",
      `bucket=${BUCKET}`,
      `fileprefix=${fileprefix ?? `${id}/objects/`}`,
      `datacenter=${REGION}`,
      "signature=v4",
      "protocol=http",
      "partsize=1GiB",
      "host=127.0.0.1",
      `port=${new URL(standin.url).port}`,
      "requeststyle=path",
    ],
    repo,
    { env: { ...(cli.env() as Record<string, string>), ...DUMMY_AWS } },
  );
  if (init.exitCode !== 0) throw new Error(`initremote failed: ${init.stderr}`);
  return fileprefix ?? `${id}/objects/`;
}

async function push(repo: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const proc = spawn({
    cmd: [process.execPath, "run", cli.entry, "dataset", "push", ...args],
    cwd: repo,
    // The size check's listing goes to the stand-in, never to Amazon.
    env: cli.env({ NEMAR_TEST_S3_ENDPOINT: standin.url, ...extraEnv }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { output: stripAnsi(`${stdout}\n${stderr}`), exitCode };
}

/** The annexed paths a fresh clone of `bare` sees recorded at the remote with `uuid`. */
async function recordedOnOrigin(bare: string, uuid: string): Promise<string[]> {
  bareCounter += 1;
  const clone = join(scratch.root, `clone-${bareCounter}`);
  await must(["git", "clone", "-q", bare, clone]);
  await must(["git", "config", "user.email", "test@test.com"], clone);
  await must(["git", "config", "user.name", "Test"], clone);
  await must(["git", "annex", "init", "-q", "reader"], clone);
  const found = await must(["git", "annex", "find", "--include", "*", "--in", uuid], clone);
  return found.split("\n").filter(Boolean).sort();
}

describe("pushToGitHub when only the git-annex branch is refused", () => {
  test("(A) success with a warning: main advanced, git-annex unchanged", async () => {
    const { repo, bare } = await dataset("contract", ["sub-01/a.edf"]);
    const first = await pushToGitHub(repo, "origin");
    expect(first).toEqual({ success: true });
    const annexBefore = await refOid(bare, "refs/heads/git-annex");
    expect(annexBefore).not.toBeNull();

    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "more data"], repo);
    refuseAnnexBranch(bare);

    const result = await pushToGitHub(repo, "origin");
    expect(result.success).toBe(true);
    expect(result.warning).toContain("git-annex branch failed");
    expect(await refOid(bare, "refs/heads/main")).toBe(
      await must(["git", "rev-parse", "HEAD"], repo),
    );
    expect(await refOid(bare, "refs/heads/git-annex")).toBe(annexBefore);
  });
});

describe("nemar dataset push (entry point)", () => {
  test("(B) git-annex branch refused: exit 1, the re-run message, no remote git-annex ref", async () => {
    const { repo, bare } = await dataset("annex-refused", ["sub-01/a.edf"]);
    refuseAnnexBranch(bare);

    const r = await push(repo, ["--no-s3"]);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("Main branch pushed, but the git-annex branch was not");
    expect(r.output).toContain(
      "The S3 copies are not recorded on GitHub yet, so clones cannot get this data. Re-run 'nemar dataset push'",
    );
    expect(r.output).not.toContain("Pushed to GitHub");
    expect(await refOid(bare, "refs/heads/main")).not.toBeNull();
    expect(await refOid(bare, "refs/heads/git-annex")).toBeNull();
  });

  test("copies data first: the pushed git-annex branch records every copy", async () => {
    const files = ["sub-01/a.edf", "sub-01/b.edf", "sub-02/c.edf"];
    const { repo, bare } = await dataset("copy-then-git", files);
    const prefix = await dataRemote(repo, bare);
    const uuid = await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-uuid`], repo);

    // A credential cached by an earlier run: the copy must not leave it (or its own) behind.
    const credsDir = join(repo, ".git", "annex", "creds");
    mkdirSync(credsDir, { recursive: true });
    writeFileSync(join(credsDir, uuid), "stale-key\nstale-secret\n");

    cli.reset();
    const r = await push(repo);
    expect(r.output).toContain("Pushed to GitHub");
    expect(r.exitCode).toBe(0);
    // The renewing copy path ran with the stand-in's credentials.
    expect(cli.requests.some((q) => q.path.endsWith("/upload-credentials"))).toBe(true);
    expect(r.output).toContain(`all ${files.length} annexed file(s) recorded at ${S3_REMOTE_NAME}`);
    // And each was compared with a listing of the dataset's own prefix: one before the copy, to
    // reconcile the location log, and one after it, to decide.
    expect(r.output).toContain(`${files.length} size-checked against a listing of the remote`);
    expect(standin.calls("ListObjectsV2").filter((c) => c.key === prefix)).toHaveLength(2);
    expect(await recordedOnOrigin(bare, uuid)).toEqual([...files].sort());
    expect(existsSync(credsDir) ? readdirSync(credsDir) : []).toEqual([]);
  });

  test("a failed copy exits 1 and pushes no git: remote main unchanged", async () => {
    const { repo, bare } = await dataset("copy-fails", ["sub-01/a.edf"]);
    const prefix = await dataRemote(repo, bare);
    // A first push that succeeds, so the remote has a main to keep.
    expect((await push(repo)).exitCode).toBe(0);
    const mainBefore = await refOid(bare, "refs/heads/main");
    const annexBefore = await refOid(bare, "refs/heads/git-annex");
    expect(mainBefore).not.toBeNull();

    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "more data"], repo);
    // The data remote refuses writes: the copy of the new file fails.
    standin.inject("PutObject", { status: 403, code: "AccessDenied" });
    const listedBefore = standin.calls("ListObjectsV2").filter((c) => c.key === prefix).length;
    let r: Awaited<ReturnType<typeof push>>;
    try {
      r = await push(repo);
    } finally {
      standin.clearFaults();
    }
    // The listing before the copy is taken; a copy that failed is not followed by another.
    expect(standin.calls("ListObjectsV2").filter((c) => c.key === prefix)).toHaveLength(
      listedBefore + 1,
    );
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("S3 push failed");
    expect(r.output).toContain("Nothing was pushed to GitHub");
    // Nothing was sent or recorded, so pushing git alone is offered.
    expect(r.output).toContain("push git alone with 'nemar dataset push --no-s3'");
    expect(await refOid(bare, "refs/heads/main")).toBe(mainBefore);
    expect(await refOid(bare, "refs/heads/git-annex")).toBe(annexBefore);
  });

  test("a copy that sent one file and failed on another never offers to push git alone", async () => {
    const { repo, bare } = await dataset("copy-partly-fails", ["sub-01/a.edf"]);
    const prefix = await dataRemote(repo, bare);
    const uuid = await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-uuid`], repo);
    expect((await push(repo)).exitCode).toBe(0);
    const mainBefore = await refOid(bare, "refs/heads/main");

    for (const p of ["sub-02/b.edf", "sub-02/c.edf"]) writeFile(repo, p, `${p}:`.padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf", "sub-02/c.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "two more"], repo);
    const refused = `${prefix}${await must(["git", "annex", "lookupkey", "sub-02/c.edf"], repo)}`;
    standin.inject("PutObject", { status: 403, code: "AccessDenied", key: refused });
    let r: Awaited<ReturnType<typeof push>>;
    try {
      r = await push(repo);
    } finally {
      standin.clearFaults();
    }
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("S3 push failed");
    // b.edf went out and is recorded at the remote, which no size check confirmed.
    const recorded = await must(["git", "annex", "find", "--include", "*", "--in", uuid], repo);
    expect(recorded.split("\n")).toContain("sub-02/b.edf");
    expect(r.output).toContain("git must not be pushed on its own");
    expect(r.output).not.toContain("--no-s3");
    expect(await refOid(bare, "refs/heads/main")).toBe(mainBefore);
  });

  test("the environment-credential fallback sends a withdrawn wrong-size key again, never records it from a HEAD", async () => {
    const { repo, bare } = await dataset("fallback-withdrawn", ["sub-01/a.edf"]);
    const prefix = await dataRemote(repo, bare);
    const uuid = await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-uuid`], repo);
    expect((await push(repo)).exitCode).toBe(0);
    const key = `${prefix}${await must(["git", "annex", "lookupkey", "sub-01/a.edf"], repo)}`;
    expect(standin.current(BUCKET, key)?.data.length).toBe(4000);

    // The object is cut short behind the location log's back.
    standin.putObject(BUCKET, key, new Uint8Array(1000));
    // A push with NEMAR's credentials lists it, withdraws the record, and fails to send it again:
    // the record stays withdrawn.
    standin.inject("PutObject", { status: 403, code: "AccessDenied" });
    try {
      expect((await push(repo)).exitCode).toBe(1);
    } finally {
      standin.clearFaults();
    }
    const recorded = async () =>
      (await must(["git", "annex", "find", "--include", "*", "--in", uuid], repo))
        .split("\n")
        .filter(Boolean);
    expect(await recorded()).toEqual([]);
    expect(standin.current(BUCKET, key)?.data.length).toBe(1000);

    // No upload credentials this time: the push copies with the environment's AWS keys, because the
    // server still names the place this clone's remote stores to.
    refuseCredentials = true;
    answerDownload = true;
    let r: Awaited<ReturnType<typeof push>>;
    try {
      r = await push(repo, [], DUMMY_AWS);
    } finally {
      refuseCredentials = false;
      answerDownload = false;
    }
    expect(r.output).toContain("Falling back to environment credentials");
    expect(r.output).toContain("object sizes at the remote were NOT checked");
    expect(r.exitCode).toBe(0);
    // Recorded present only because it was sent: the short object was overwritten in full.
    expect(await recorded()).toEqual(["sub-01/a.edf"]);
    expect(standin.current(BUCKET, key)?.data.length).toBe(4000);
  });

  const NOT_THERE = "NEMAR did not confirm that nemar-s3 is where this dataset is";
  test.each([
    ["the server does not answer", undefined, null, "not stood in", "NEMAR did not confirm where"],
    [
      "the server names the staged place and the clone the public one",
      undefined,
      "prepublish/",
      "fileprefix is",
      NOT_THERE,
    ],
    [
      "the clone names the staged place and the server the public one",
      "prepublish/",
      "",
      "fileprefix is prepublish/",
      NOT_THERE,
    ],
  ])(
    "the environment's keys copy nothing when %s",
    async (_name, recorded, named, says, headline) => {
      const { repo, bare } = await dataset("fallback-unconfirmed", ["sub-01/a.edf"]);
      const id = basename(bare, ".git");
      await dataRemote(repo, bare, `${recorded ?? ""}${id}/objects/`);
      const putsBefore = standin.opCount("PutObject");
      refuseCredentials = true;
      answerDownload = named !== null;
      answeredS3 = named === null ? null : { prefix: `${named}${id}/objects` };
      let r: Awaited<ReturnType<typeof push>>;
      try {
        r = await push(repo, [], DUMMY_AWS);
      } finally {
        refuseCredentials = false;
        answerDownload = false;
        answeredS3 = null;
      }
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain(headline);
      expect(r.output).toContain(says);
      expect(r.output).toContain("Nothing was copied or pushed.");
      expect(standin.opCount("PutObject")).toBe(putsBefore);
      expect(await refOid(bare, "refs/heads/main")).toBeNull();
    },
  );

  /** Run `fn` with the stand-in API in another state, and put it back. */
  async function standing<T>(
    state: {
      refusal?: typeof uploadRefusal;
      silent?: boolean;
      download?: boolean;
      location?: string | undefined;
      visible?: boolean;
      saysAccepts?: boolean;
      downloadRefusal?: typeof downloadRefusal;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    uploadRefusal = state.refusal ?? null;
    refuseCredentials = state.silent ?? false;
    answerDownload = state.download ?? false;
    storageLocation = "location" in state ? state.location : "public";
    isPublic = state.visible ?? false;
    saysAcceptsUploads = state.saysAccepts ?? true;
    downloadRefusal = state.downloadRefusal ?? null;
    try {
      return await fn();
    } finally {
      uploadRefusal = null;
      refuseCredentials = false;
      answerDownload = false;
      storageLocation = "public";
      isPublic = false;
      saysAcceptsUploads = true;
      downloadRefusal = null;
    }
  }

  /** Signed out: a config directory with no account. The API address still names the stand-in. */
  function signedOut(): Record<string, string> {
    const dir = join(scratch.root, "signed-out");
    mkdirSync(dir, { recursive: true });
    const configured = JSON.parse(
      readFileSync(join(cli.env().NEMAR_CONFIG_DIR as string, "config.json"), "utf8"),
    );
    return { NEMAR_CONFIG_DIR: dir, [API_URL_OVERRIDE_ENV]: configured.accounts.root.apiUrl };
  }

  const READ_ONLY = {
    status: 403,
    body: { error: "Your access to this dataset is read-only", code: "collaborator_read_only" },
  };

  describe("with nothing to send", () => {
    test.each([
      ["signed out", {}, true],
      ["the credentials route answering 500", { silent: true }, false],
      ["upload refused to this person", { refusal: READ_ONLY }, false],
    ])("%s: a README-only commit is pushed", async (_name, state, out) => {
      const { repo, bare } = await dataset("readme-only", ["sub-01/a.edf"]);
      await dataRemote(repo, bare);
      expect((await push(repo)).exitCode).toBe(0);
      writeFile(repo, "README.md", "changed\n");
      await must(["git", "commit", "-qam", "README only"], repo);
      const putsBefore = standin.opCount("PutObject");
      const r = await standing(state, () => push(repo, [], out ? signedOut() : {}));
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("No data to send to nemar-s3; pushing git only.");
      expect(await refOid(bare, "refs/heads/main")).toBe(
        await must(["git", "rev-parse", "HEAD"], repo),
      );
      expect(standin.opCount("PutObject")).toBe(putsBefore);
    });

    test("content this clone does not have cannot be sent, and that is said", async () => {
      const { repo, bare } = await dataset("content-nowhere", ["sub-01/a.edf", "sub-01/b.edf"]);
      await dataRemote(repo, bare);
      await must(["git", "annex", "drop", "--force", "sub-01/b.edf"], repo);
      await must(["git", "annex", "copy", "--to", S3_REMOTE_NAME, "sub-01/a.edf"], repo).catch(
        () => "",
      );
      const uuid = await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-uuid`], repo);
      const key = await must(["git", "annex", "lookupkey", "sub-01/a.edf"], repo);
      await must(["git", "annex", "setpresentkey", key, uuid, "1"], repo);
      const r = await standing({ silent: true }, () => push(repo));
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("1 data file(s) are recorded neither here nor at nemar-s3");
    });
  });

  describe("with data to send and no upload credentials", () => {
    /** The push stopped, sent nothing and left origin alone. */
    async function stopped(
      name: string,
      state: Parameters<typeof standing>[0],
      extra: () => Record<string, string> = () => ({}),
    ): Promise<string> {
      const { repo, bare } = await dataset(name, ["sub-01/a.edf"]);
      await dataRemote(repo, bare);
      const putsBefore = standin.opCount("PutObject");
      const r = await standing(state, () => push(repo, [], { ...DUMMY_AWS, ...extra() }));
      expect(r.exitCode, r.output).toBe(1);
      expect(r.output).toContain("Nothing was copied or pushed.");
      expect(r.output).toContain("nemar dataset push --no-s3");
      expect(r.output).not.toContain("Falling back to environment credentials");
      expect(standin.opCount("PutObject")).toBe(putsBefore);
      expect(await refOid(bare, "refs/heads/main")).toBeNull();
      return r.output;
    }

    test("signed out: told to sign in", async () => {
      const output = await stopped("signed-out-data", { download: true }, signedOut);
      expect(output).toContain("Sign in with 'nemar auth login'");
      expect(output).not.toContain("Try again later");
    });

    test.each([
      ["read-only access", READ_ONLY],
      ["an old CLI", { status: 426, body: { error: "CLI version too old" } }],
      ["no such dataset", { status: 404, body: { error: "Dataset not found" } }],
      [
        "storage that is open to anyone",
        { status: 409, body: { error: "It is not private", code: "dataset_storage_not_private" } },
      ],
      [
        "storage not shown to be private",
        { status: 503, body: { error: "Not confirmed", code: "dataset_storage_not_private" } },
      ],
      [
        "a publication under way",
        { status: 503, body: { error: "Being published", code: "dataset_being_published" } },
      ],
    ])("a refusal is final, though the server confirms the place: %s", async (_name, refusal) => {
      const output = await stopped("refused-data", { refusal, download: true });
      expect(output).toContain("NEMAR refused upload credentials");
      expect(output).toContain(refusal.body.error);
      expect(output).not.toContain("Try again later");
    });

    test.each([
      [409, "It is not private", "dataset_storage_not_private"],
      [503, "Not confirmed", "dataset_storage_not_private"],
      [503, "Being published", "dataset_being_published"],
    ])(
      "no answer about the upload, and the place refuses it with %i (%s)",
      async (status, error, code) => {
        const refusal = { status, body: { error, code } };
        cli.reset();
        const output = await stopped("silent-and-open", { silent: true, downloadRefusal: refusal });
        expect(output).toContain("NEMAR refused uploads to zz");
        expect(output).toContain(error);
        expect(output).not.toContain("Try again later");
        const asked = cli.requests.filter((q) => q.path.endsWith("/download-credentials"));
        expect(asked.length).toBeGreaterThan(0);
        for (const { body } of asked) expect(body?.for_upload).toBe(true);
      },
    );

    test("a private dataset whose server does not say that it takes uploads is not a yes", async () => {
      const state = { silent: true, download: true, saysAccepts: false };
      const output = await stopped("accepts-unsaid", state);
      expect(output).toContain("did not confirm that zz");
      expect(output).toContain("AWS keys from the environment are not used");
    });

    test("a private dataset whose server says so takes them", async () => {
      const { repo, bare } = await dataset("accepts-said", ["sub-01/a.edf"]);
      const prefix = await dataRemote(repo, bare);
      const r = await standing({ silent: true, download: true }, () => push(repo, [], DUMMY_AWS));
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("Falling back to environment credentials");
      const key = await must(["git", "annex", "lookupkey", "sub-01/a.edf"], repo);
      expect(standin.current(BUCKET, `${prefix}${key}`)?.data.length).toBe(4000);
      expect(await refOid(bare, "refs/heads/main")).not.toBeNull();
    });

    test("a dataset being moved to public storage takes nothing", async () => {
      const state = { silent: true, download: true, location: "promoting" };
      const output = await stopped("promoting", state);
      expect(output).toContain("nothing may be added to it meanwhile");
    });

    test("a server that does not say whether it takes data is not a yes", async () => {
      const state = { silent: true, download: true, location: undefined };
      await stopped("location-unsaid", state);
    });

    test("a server that names no place at all is asked again later", async () => {
      expect(await stopped("no-place", { silent: true })).toContain("Try again later.");
    });

    test("a public dataset's place is confirmed by the refusal of its download credentials", async () => {
      const { repo, bare } = await dataset("public-confirmed", ["sub-01/a.edf"]);
      const prefix = await dataRemote(repo, bare);
      const state = { silent: true, download: true, visible: true, saysAccepts: false };
      const r = await standing(state, () => push(repo, [], DUMMY_AWS));
      expect(r.exitCode, r.output).toBe(0);
      expect(r.output).toContain("Falling back to environment credentials");
      const key = await must(["git", "annex", "lookupkey", "sub-01/a.edf"], repo);
      expect(standin.current(BUCKET, `${prefix}${key}`)?.data.length).toBe(4000);
    });
  });

  test("renewed credentials for another place stop the copy and say the storage moved", async () => {
    const { repo, bare } = await dataset("moved-mid-copy", ["sub-01/a.edf"]);
    const prefix = await dataRemote(repo, bare);
    const putsBefore = standin.opCount("PutObject");
    // The first lease is short, so the copy renews it before it sends anything.
    uploadAnswers.push({ minutes: 5 }, { minutes: 120, prefix: `prepublish/${prefix}` });
    const r = await push(repo);
    expect(uploadAnswers).toEqual([]);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain(
      `storage moved from s3://${BUCKET}/${prefix.slice(0, -1)}/ to s3://${BUCKET}/prepublish/${prefix.slice(0, -1)}/`,
    );
    expect(r.output).toContain("Run the same command again");
    expect(standin.opCount("PutObject")).toBe(putsBefore);
    expect(await refOid(bare, "refs/heads/main")).toBeNull();
  });

  test("a clone that already merged the new place sends there too, not where git-annex verified", async () => {
    // git-annex 10.20261113 and later keeps the configuration it verified after a merge, so the
    // branch says the new place while a copy would go to the old one.
    const { repo, bare } = await dataset("moved-and-merged", ["sub-01/a.edf"]);
    const old = await dataRemote(repo, bare);
    expect((await push(repo)).exitCode).toBe(0);
    const now = `prepublish/${old}`;
    await repointOnOrigin(bare, now);
    await must(["git", "fetch", "-q", "origin", "git-annex"], repo);
    await must(["git", "annex", "merge", "-q"], repo);
    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "more data"], repo);
    answeredS3 = { prefix: now.slice(0, -1) };
    let r: Awaited<ReturnType<typeof push>>;
    try {
      // With the environment's keys, which could write to either place and take no listing.
      r = await standing({ silent: true, download: true, location: "prepublish" }, () =>
        push(repo, [], DUMMY_AWS),
      );
    } finally {
      answeredS3 = null;
    }
    expect(r.exitCode, r.output).toBe(0);
    const key = await must(["git", "annex", "lookupkey", "sub-02/b.edf"], repo);
    expect(standin.current(BUCKET, `${now}${key}`)?.data.length).toBe(4000);
    expect(standin.current(BUCKET, `${old}${key}`)).toBeUndefined();
  });

  /** Origin's git-annex branch gets the remote's new place, as a promotion records it (ADR 0194). */
  async function repointOnOrigin(bare: string, prefix: string): Promise<void> {
    bareCounter += 1;
    const mover = join(scratch.root, `mover-${bareCounter}`);
    await must(["git", "clone", "-q", bare, mover]);
    for (const [key, value] of [
      ["user.email", "test@test.com"],
      ["user.name", "Test"],
      ["annex.security.allowed-ip-addresses", "127.0.0.1"],
    ]) {
      await must(["git", "config", key as string, value as string], mover);
    }
    await must(["git", "annex", "init", "-q", "mover"], mover);
    const moved = await run(
      ["git", "annex", "enableremote", S3_REMOTE_NAME, `fileprefix=${prefix}`],
      mover,
      { env: { ...(cli.env() as Record<string, string>), ...DUMMY_AWS } },
    );
    if (moved.exitCode !== 0) throw new Error(moved.stderr);
    // Without the hook: git-annex would hold the remote unverified here, and what moves a dataset
    // writes the branch through GitHub.
    await must(["git", "push", "-q", "--no-verify", "origin", "git-annex"], mover);
  }

  test("the push after the one that stopped takes the new place from origin and finishes there", async () => {
    const { repo, bare } = await dataset("moved-second-run", ["sub-01/a.edf"]);
    const old = await dataRemote(repo, bare);
    expect((await push(repo)).exitCode).toBe(0);
    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "more data"], repo);
    const now = `prepublish/${old}`;
    uploadAnswers.push({ minutes: 5 }, { minutes: 120, prefix: now.slice(0, -1) });
    const first = await push(repo);
    expect(first.exitCode, first.output).toBe(1);
    expect(first.output).toContain("storage moved from");

    // What moves a dataset copies its objects, the marker first, and records the place on origin.
    for (const key of standin.keys(BUCKET, old)) {
      const data = standin.current(BUCKET, key)?.data as Uint8Array;
      standin.putObject(BUCKET, `prepublish/${key}`, data);
    }
    answeredS3 = { prefix: now.slice(0, -1) };
    try {
      // Origin does not say so yet: refused, and the person is told what would change that.
      const early = await push(repo);
      expect(early.exitCode, early.output).toBe(1);
      expect(early.output).toContain("The git-annex branch at origin was fetched and does not");
      expect(early.output).toContain("support@nemar.org");

      await repointOnOrigin(bare, now);
      const second = await push(repo);
      expect(second.exitCode, second.output).toBe(0);
    } finally {
      answeredS3 = null;
    }
    const key = await must(["git", "annex", "lookupkey", "sub-02/b.edf"], repo);
    expect(standin.current(BUCKET, `${now}${key}`)?.data.length).toBe(4000);
    expect(standin.current(BUCKET, `${old}${key}`)).toBeUndefined();
    expect(await refOid(bare, "refs/heads/main")).toBe(
      await must(["git", "rev-parse", "HEAD"], repo),
    );
  });

  test("a send whose location log cannot be read back never offers to push git alone", async () => {
    const { repo, bare } = await dataset("log-unreadable", ["sub-01/a.edf"]);
    const prefix = await dataRemote(repo, bare);
    const uuid = await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-uuid`], repo);
    expect((await push(repo)).exitCode).toBe(0);
    const mainBefore = await refOid(bare, "refs/heads/main");

    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "one more"], repo);
    const key = `${prefix}${await must(["git", "annex", "lookupkey", "sub-02/b.edf"], repo)}`;
    // As b.edf's object is written, git's index is cut short: the copy finishes and git-annex
    // records it, and the read of the location log that follows fails, as a real damaged index
    // makes it fail (git annex find lists paths through the index).
    const index = join(repo, ".git", "index");
    const saved = readFileSync(index);
    standin.beforeOp(
      "PutObject",
      () => writeFileSync(index, saved.subarray(0, 12)),
      standin.opCount("PutObject") + 1,
    );
    let r: Awaited<ReturnType<typeof push>>;
    try {
      r = await push(repo);
    } finally {
      writeFileSync(index, saved);
    }
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("Could not read the annex location log after copying");
    // b.edf went out and git-annex recorded it, which no size check confirmed.
    expect(standin.current(BUCKET, key)?.data.length).toBe(4000);
    const recorded = await must(["git", "annex", "find", "--include", "*", "--in", uuid], repo);
    expect(recorded.split("\n")).toContain("sub-02/b.edf");
    expect(r.output).toContain("git must not be pushed on its own");
    expect(r.output).not.toContain("--no-s3");
    expect(await refOid(bare, "refs/heads/main")).toBe(mainBefore);
  });

  test("a remote that stores elsewhere is refused before any copy, and the stop says nothing changed", async () => {
    const { repo, bare } = await dataset("stores-elsewhere", ["sub-01/a.edf"]);
    // The backend lists `<id>/objects/`; this remote stores under another dataset's prefix.
    await dataRemote(repo, bare, "nm099900/objects/");
    const putsBefore = standin.opCount("PutObject");
    const r = await push(repo);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("nothing shows that the listing of");
    expect(standin.opCount("PutObject")).toBe(putsBefore);
    expect(r.output).toContain(
      "this run sent nothing and changed nothing in the location log. Once the cause above is fixed, re-run 'nemar dataset push'.",
    );
    expect(r.output).not.toContain("records copies whose sizes at the remote were not checked");
    expect(await refOid(bare, "refs/heads/main")).toBeNull();
  });

  test.each([
    ["no prefix", { prefix: "" }, "does not say where its objects are stored"],
    ["another dataset's prefix", { prefix: "zz999999/objects" }, "is not this dataset's storage"],
  ])("credentials that name %s stop the push, without the environment's", async (_n, s3, says) => {
    const { repo, bare } = await dataset("bad-prefix", ["sub-01/a.edf"]);
    await dataRemote(repo, bare);
    const putsBefore = standin.opCount("PutObject");
    answeredS3 = s3;
    let r: Awaited<ReturnType<typeof push>>;
    try {
      r = await push(repo);
    } finally {
      answeredS3 = null;
    }
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain(says);
    expect(r.output).toContain("Update the NEMAR CLI (");
    expect(r.output).toContain("write to support@nemar.org about zz");
    expect(r.output).toContain("Nothing was copied or pushed.");
    expect(r.output).toContain("nemar dataset push --no-s3");
    expect(r.output).not.toContain("Falling back to environment credentials");
    expect(standin.opCount("PutObject")).toBe(putsBefore);
    expect(await refOid(bare, "refs/heads/main")).toBeNull();
  });
});
