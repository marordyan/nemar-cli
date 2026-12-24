/**
 * Push, upload, sandbox and normalize work on git-annex 10.20261113 and later (#2675).
 *
 * That git-annex leaves a special remote another repository set up unverified when a clone enables
 * it (`automatic` after autoenable, `manual` after `enableremote`), and its pre-push hook then
 * refuses every `git push` until `git annex verifyremote` vouches for it. Each NEMAR path that
 * pushes vouches only for the `nemar-s3` the backend's S3 configuration names for the dataset
 * (`expectedFromS3Config`), over the remotes NEMAR expects of any clone of it
 * (`defaultExpectedRemotes`), and refuses anything else by name without vouching; a pipeline
 * clone (normalize) enables no remote at all. On a git-annex without the gate (CI's
 * 10.20251029) the same tests pass, or skip with the reason printed.
 *
 * The real CLI entry point runs in a child with an environment built from nothing: the backend is
 * a local Bun.serve stand-in (the API URL override, `API_URL_OVERRIDE_ENV`, and an isolated
 * NEMAR_CONFIG_DIR), GitHub's `nemarDatasets` URLs are rewritten to local bare repositories and
 * git may use the file protocol only, `gh` is a stub that answers its version, and every S3 remote
 * points at the local S3 stand-in: git-annex reads it from the remote's own recorded host, and
 * NEMAR's verification from `NEMAR_TEST_S3_ENDPOINT` (never a real bucket). The datasets are
 * shaped like production (see test/download-unverified-remote.test.ts): an `on` dataset carries
 * OpenNeuro's `s3-PUBLIC` and NEMAR's `nemar-s3`, an `nm` dataset `nemar-s3` alone, both
 * `autoenable=true`. A staging-shaped dataset keeps its content in `nemar-dev`, the bucket the
 * staging backend names. The ids name nothing real.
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
import { saveAndPush } from "../src/commands/sandbox";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { cloneDataset } from "../src/lib/git-annex/clone-push";
import { expectedFromS3Config } from "../src/lib/git-annex/remote-verify";
import { normalizeDatasetRepo, planDatasetNormalization } from "../src/lib/normalize-dataset";
import type { UploadProgress, UploadStep } from "../src/lib/upload-progress";
import { runDataSteps } from "../src/lib/upload/data-steps";
import { pushMetadata } from "../src/lib/upload/finalize";
import type { DatasetInfo } from "../src/lib/upload/types";
import { makeScratch } from "./helpers/annex-repo";
import { type IsolatedCli, type RecordedRequest, startIsolatedCli } from "./helpers/isolated-cli";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const GATED = Bun.spawnSync(["git", "annex", "verifyremote", "--help"], {
  stdout: "ignore",
  stderr: "ignore",
}).success;
const VERSION = new TextDecoder()
  .decode(Bun.spawnSync(["git", "annex", "version", "--raw"]).stdout)
  .trim();
const GATE_REASON = "needs git-annex 10.20261113 or later (the unverified-remote gate)";
console.log(
  `[push-upload-unverified-remote] git-annex ${VERSION}, gate ${GATED ? "present" : `absent: refusal tests skipped, ${GATE_REASON}`}`,
);

const REGION = "us-east-2";
const FILES: Record<string, string> = {
  "sub-01/eeg/sub-01_task-rest_eeg.edf": "recording one bytes\n",
  "sub-02/eeg/sub-02_task-rest_eeg.edf": "recording two, other bytes\n",
};

/** What the backend says of each dataset: the bucket its S3 configuration names. */
const BACKEND: Record<string, { bucket: string; source?: string; sourceId?: string }> = {};

const scratch = makeScratch("push-upload-unverified-remote");
let standin: S3Standin;
let cli: IsolatedCli;
let env: Record<string, string>;
let port: string;

function credentialsAnswer(id: string): Response {
  return Response.json({
    credentials: {
      access_key_id: DUMMY_AWS.AWS_ACCESS_KEY_ID,
      secret_access_key: DUMMY_AWS.AWS_SECRET_ACCESS_KEY,
      session_token: "dummy-session-token",
      expiration: new Date(Date.now() + 2 * 3600_000).toISOString(),
    },
    s3: { bucket: BACKEND[id]?.bucket, region: REGION, prefix: `${id}/objects` },
  });
}

function apiAnswer(req: RecordedRequest): Response {
  const match = /^\/datasets\/([a-z]{2}\d{6})(\/.*)?$/.exec(req.path);
  const id = match?.[1];
  if (!id || !BACKEND[id]) return Response.json({ error: "not stood in" }, { status: 404 });
  const rest = match?.[2] ?? "";
  if (req.method === "GET" && rest === "") {
    return Response.json({
      dataset: {
        dataset_id: id,
        name: "A production-shaped dataset",
        github_repo: `nemarDatasets/${id}`,
        ...(BACKEND[id]?.source
          ? { source: BACKEND[id]?.source, source_id: BACKEND[id]?.sourceId }
          : {}),
        // Private, so a push to main is allowed (a public dataset's main is protected).
        visibility: "private",
        status: "active",
      },
    });
  }
  if (req.method === "GET" && rest === "/versions") {
    return Response.json({ dataset_id: id, current_version: "v1.0.0", versions: [] });
  }
  if (
    req.method === "POST" &&
    (rest === "/upload-credentials" || rest === "/download-credentials")
  ) {
    return credentialsAnswer(id);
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

/** A git config value, empty when unset. */
async function config(cwd: string, key: string): Promise<string> {
  const p = spawn(["git", "config", "--get", key], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout] = await Promise.all([new Response(p.stdout).text(), p.exited]);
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

/** Run `body` with the test's environment in this process, for an in-process call. */
async function inEnv<T>(body: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    return await body();
  } finally {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = saved[key];
    }
  }
}

const DUMMY_AWS = {
  AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000002",
  AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForPushTest",
};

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
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'gh version 2.80.0 (stand-in)'\n");
  chmodSync(join(bin, "gh"), 0o755);
  const dir = cli.env().NEMAR_CONFIG_DIR as string;
  const apiUrl = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).accounts.root
    .apiUrl as string;
  env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    // Inside the scratch root, so a command's own temporary clone (a release's) goes with it.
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
    // Any aws CLI call that is not NEMAR's own reaches the stand-in, never AWS.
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

/** The `s3-PUBLIC` parameters OpenNeuro's mirror records, at the stand-in. */
function s3PublicParams(ds: string, overrides: Record<string, string>): string[] {
  const fields: Record<string, string> = {
    type: "S3",
    bucket: "openneuro.org",
    fileprefix: `${ds}/`,
    exporttree: "yes",
    versioning: "yes",
    encryption: "none",
    autoenable: "true",
    datacenter: "US",
    partsize: "1GiB",
    public: "no",
    publicurl: `${standin.url}/openneuro.org`,
    host: "127.0.0.1",
    port,
    protocol: "http",
    requeststyle: "path",
    ...overrides,
  };
  return Object.entries(fields).map(([k, v]) => `${k}=${v}`);
}

/**
 * A published dataset in its bare repository under the rewritten `nemarDatasets` URL: for an `on`
 * id OpenNeuro's export to `s3-PUBLIC` first; then `nemar-s3` at `recordedBucket` holding every
 * key; and, with `extraRemote`, a third special remote (`backup`, rsync) NEMAR knows nothing of,
 * also `autoenable=true`. The backend names `backendBucket` (default `recordedBucket`).
 */
async function publishDataset(
  id: string,
  options: {
    recordedBucket?: string;
    backendBucket?: string;
    s3Public?: Record<string, string>;
    extraRemote?: boolean;
  } = {},
): Promise<string> {
  const recordedBucket = options.recordedBucket ?? "nemar";
  const ds = `ds${id.slice(2)}`;
  BACKEND[id] = {
    bucket: options.backendBucket ?? recordedBucket,
    ...(id.startsWith("on") ? { source: "openneuro", sourceId: ds } : {}),
  };
  const work = join(scratch.root, `upstream-${id}`);
  mkdirSync(work, { recursive: true });
  await sh(work, ["git", "init", "-q", "-b", "main"]);
  await sh(work, ["git", "annex", "init", "-q", "upstream"], DUMMY_AWS);
  if (id.startsWith("on")) {
    await sh(
      work,
      ["git", "annex", "initremote", "s3-PUBLIC", ...s3PublicParams(ds, options.s3Public ?? {})],
      DUMMY_AWS,
    );
  }
  writeFileSync(
    join(work, "dataset_description.json"),
    `${JSON.stringify({ Name: "A production-shaped dataset", BIDSVersion: "1.9.0", Version: "1.0.0" })}\n`,
  );
  await sh(work, ["git", "add", "dataset_description.json"]);
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), content);
    await sh(work, ["git", "annex", "add", path]);
  }
  await sh(work, ["git", "commit", "-q", "-m", "snapshot 1.0.0"]);
  if (id.startsWith("on")) {
    await sh(work, ["git", "annex", "export", "main", "--to", "s3-PUBLIC"], DUMMY_AWS);
  }
  await sh(
    work,
    [
      "git",
      "annex",
      "initremote",
      "nemar-s3",
      "type=S3",
      "encryption=none",
      `bucket=${recordedBucket}`,
      `fileprefix=${id}/objects/`,
      `datacenter=${REGION}`,
      "signature=v4",
      "autoenable=true",
      "protocol=http",
      "partsize=1GiB",
      `publicurl=https://${recordedBucket}.s3.${REGION}.amazonaws.com`,
      "host=127.0.0.1",
      `port=${port}`,
      "requeststyle=path",
    ],
    DUMMY_AWS,
  );
  await sh(work, ["git", "annex", "copy", "--to", "nemar-s3", "."], DUMMY_AWS);
  if (id.startsWith("on")) {
    // The import's last commit, which the download's port check looks for.
    mkdirSync(join(work, ".nemar"), { recursive: true });
    writeFileSync(join(work, ".nemar", "metadata.json"), '{"version":"2.0"}\n');
    await sh(work, ["git", "add", ".nemar/metadata.json"]);
    await sh(work, [
      "git",
      "commit",
      "-q",
      "-m",
      `Add NEMAR metadata (imported from OpenNeuro ${ds})`,
    ]);
  }
  if (options.extraRemote) {
    const store = join(scratch.root, `backup-${id}`);
    mkdirSync(store, { recursive: true });
    await sh(work, [
      "git",
      "annex",
      "initremote",
      "backup",
      "type=rsync",
      `rsyncurl=${store}`,
      "encryption=none",
      "autoenable=true",
    ]);
  }
  const bare = join(scratch.root, "gh", `${id}.git`);
  await sh(scratch.root, ["git", "init", "-q", "--bare", "-b", "main", bare]);
  await sh(work, ["git", "push", "-q", bare, "main", "git-annex"]);
  return bare;
}

/** `nemar dataset clone`, then a changed file and a new annexed one, committed. */
async function cloneWithChange(id: string): Promise<string> {
  const out = join(scratch.root, `clone-${id}`);
  const cloned = await nemar(scratch.root, ["dataset", "clone", id, "-o", out]);
  expect(cloned.code, cloned.log).toBe(0);
  writeFileSync(join(out, "CHANGES"), "1.0.1 new recording\n");
  mkdirSync(join(out, "sub-03", "eeg"), { recursive: true });
  writeFileSync(join(out, "sub-03/eeg/sub-03_task-rest_eeg.edf"), "recording three bytes\n");
  await sh(out, ["git", "annex", "add", "sub-03/eeg/sub-03_task-rest_eeg.edf"]);
  await sh(out, ["git", "add", "CHANGES"]);
  await sh(out, ["git", "commit", "-q", "-m", "Add sub-03"]);
  return out;
}

async function mainOf(repo: string): Promise<string> {
  return sh(repo, ["git", "rev-parse", "main"]);
}

/** The keys the stand-in holds under `bucket/prefix`. */
function objectsAt(bucket: string, prefix: string): string[] {
  return standin.keys(bucket, prefix);
}

describe(`nemar dataset push after a clone, on git-annex ${VERSION}`, () => {
  test("the environment reaches no real host", () => {
    expect(env[API_URL_OVERRIDE_ENV]).toStartWith("http://localhost:");
    expect(env.NEMAR_TEST_S3_ENDPOINT).toStartWith("http://");
    const r = Bun.spawnSync(["git", "ls-remote", "https://github.com/nemarOrg/no-such-repo.git"], {
      env,
    });
    expect(r.exitCode).not.toBe(0);
  });

  test("an on dataset: the data reaches nemar-s3, both branches reach GitHub, both remotes are vouched for", async () => {
    const id = "on099920";
    const bare = await publishDataset(id);
    const out = await cloneWithChange(id);
    const before = objectsAt("nemar", `${id}/objects/`).length;
    const r = await nemar(out, ["dataset", "push"]);
    expect(r.code, r.log).toBe(0);
    expect(await mainOf(bare)).toBe(await mainOf(out));
    expect(objectsAt("nemar", `${id}/objects/`).length).toBeGreaterThan(before);
    // The pushed git-annex branch records the new file at nemar-s3, so a clone can get it.
    const fresh = join(scratch.root, `fresh-${id}`);
    const got = await nemar(scratch.root, ["dataset", "download", id, "-o", fresh]);
    expect(got.code, got.log).toBe(0);
    expect(readFileSync(join(fresh, "sub-03/eeg/sub-03_task-rest_eeg.edf"), "utf8")).toBe(
      "recording three bytes\n",
    );
    if (GATED) {
      expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("verified");
      expect(await config(out, "remote.s3-PUBLIC.annex-verified")).toBe("verified");
    }
  }, 240_000);

  test("--no-s3: git alone is pushed, the push itself vouching for both remotes", async () => {
    const id = "on099921";
    const bare = await publishDataset(id);
    const out = await cloneWithChange(id);
    const r = await nemar(out, ["dataset", "push", "--no-s3"]);
    expect(r.code, r.log).toBe(0);
    expect(await mainOf(bare)).toBe(await mainOf(out));
    if (GATED) {
      expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("verified");
      expect(await config(out, "remote.s3-PUBLIC.annex-verified")).toBe("verified");
    }
  }, 240_000);

  test("a staging-shaped nm dataset (nemar-dev, as the backend says): the push vouches for it", async () => {
    const id = "nm099922";
    const bare = await publishDataset(id, { recordedBucket: "nemar-dev" });
    const out = await cloneWithChange(id);
    const before = objectsAt("nemar-dev", `${id}/objects/`).length;
    const r = await nemar(out, ["dataset", "push"]);
    expect(r.code, r.log).toBe(0);
    expect(await mainOf(bare)).toBe(await mainOf(out));
    expect(objectsAt("nemar-dev", `${id}/objects/`).length).toBe(before + 1);
    if (GATED) expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("verified");
  }, 240_000);
});

describe(`nemar dataset update from a clone, on git-annex ${VERSION}`, () => {
  test("a staging-shaped nm dataset (nemar-dev, as the backend says): the branch is pushed", async () => {
    const id = "nm099931";
    const bare = await publishDataset(id, { recordedBucket: "nemar-dev" });
    const out = join(scratch.root, `clone-${id}`);
    const cloned = await nemar(scratch.root, ["dataset", "clone", id, "-o", out]);
    expect(cloned.code, cloned.log).toBe(0);
    // A data file in an existing folder, so `git status` names it and the update uploads it.
    writeFileSync(join(out, "sub-01/eeg/sub-01_task-other_eeg.edf"), "recording three bytes\n");
    const r = await nemar(out, [
      "dataset",
      "update",
      "--branch",
      "update/add-sub-03",
      "-m",
      "Add a second task recording",
      "--description",
      "Adds the first subject's recording of the second task.",
      "--yes",
    ]);
    expect(r.log).toContain("Pushed branch");
    expect(await sh(bare, ["git", "rev-parse", "update/add-sub-03"])).toBe(
      await sh(out, ["git", "rev-parse", "HEAD"]),
    );
    if (GATED) expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("verified");
  }, 240_000);
});

describe(`nemar dataset release, a NEMAR working clone, on git-annex ${VERSION}`, () => {
  test("a staging-shaped dataset: the clone enables no remote, and the release branch is pushed", async () => {
    const id = "nm099933";
    const bare = await publishDataset(id, { recordedBucket: "nemar-dev" });
    const cwd = join(scratch.root, `release-${id}`);
    mkdirSync(cwd, { recursive: true });
    const r = await nemar(cwd, ["dataset", "release", id, "--type", "patch", "--yes"]);
    const workDir = /Working directory: (\S+)/.exec(r.log)?.[1];
    expect(r.log).toContain("Pushed branch");
    expect(await sh(bare, ["git", "branch", "--list", "release/v1.0.1"])).not.toBe("");
    expect(workDir).toStartWith(join(scratch.root, "tmp"));
    expect(await config(workDir as string, "remote.nemar-s3.annex-uuid")).toBe("");
  }, 240_000);
});

describe(`nemar admin rework revert, a NEMAR working clone, on git-annex ${VERSION}`, () => {
  test("a staging-shaped dataset: the clone enables no remote, and the revert branch is pushed", async () => {
    const id = "nm099932";
    const bare = await publishDataset(id, { recordedBucket: "nemar-dev" });
    // A tagged version, then a later change for the revert to undo.
    const work = join(scratch.root, `upstream-${id}`);
    await sh(work, ["git", "tag", "v1.0.0"]);
    writeFileSync(
      join(work, "dataset_description.json"),
      `${JSON.stringify({ Name: "A change to undo", BIDSVersion: "1.9.0", Version: "1.0.1" })}\n`,
    );
    await sh(work, ["git", "add", "dataset_description.json"]);
    await sh(work, ["git", "commit", "-q", "-m", "1.0.1"]);
    await sh(work, ["git", "push", "-q", bare, "main", "git-annex", "--tags"]);
    const cwd = join(scratch.root, `revert-${id}`);
    mkdirSync(cwd, { recursive: true });
    const r = await nemar(cwd, ["admin", "rework", "revert", id, "1.0.0", "--yes"]);
    expect(r.log).toContain("Pushed branch to GitHub");
    const branches = await sh(bare, ["git", "branch", "--list", "revert*"]);
    expect(branches).not.toBe("");
    const [clone] = readdirSync(cwd).filter((d) => d.startsWith(`${id}-revert-`));
    expect(clone).toBeDefined();
    expect(await config(join(cwd, clone as string), "remote.nemar-s3.annex-uuid")).toBe("");
  }, 240_000);
});

describe.skipIf(!GATED)(
  "a remote that is not the one NEMAR expects is refused by name and never vouched for (needs the gate)",
  () => {
    test("nemar-s3 records another bucket than the backend names: nothing is copied or pushed", async () => {
      const id = "nm099923";
      const bare = await publishDataset(id, {
        recordedBucket: "elsewhere",
        backendBucket: "nemar",
      });
      const out = await cloneWithChange(id);
      const before = await mainOf(bare);
      const stored = objectsAt("elsewhere", `${id}/objects/`).length;
      const r = await nemar(out, ["dataset", "push"]);
      expect(r.code).toBe(1);
      // The place is compared before anything is vouched for, on every git-annex version.
      expect(r.log).toContain("nothing shows that the listing of");
      expect(r.log).toContain("bucket is elsewhere, expected nemar");
      expect(r.log).toContain("write to support@nemar.org");
      // `automatic`: the clone autoenabled it, and enabling it again by name keeps that state.
      expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("automatic");
      expect(await mainOf(bare)).toBe(before);
      expect(objectsAt("elsewhere", `${id}/objects/`).length).toBe(stored);
    }, 240_000);

    test("s3-PUBLIC is not OpenNeuro's export of the dataset: --no-s3 is refused, s3-PUBLIC stays unverified", async () => {
      const id = "on099924";
      const bare = await publishDataset(id, { s3Public: { bucket: "elsewhere.example" } });
      const out = await cloneWithChange(id);
      const before = await mainOf(bare);
      const r = await nemar(out, ["dataset", "push", "--no-s3"]);
      expect(r.code).toBe(1);
      expect(r.log).toContain("git-annex has not verified the special remote s3-PUBLIC");
      expect(r.log).toContain("bucket is elsewhere.example, expected openneuro.org");
      expect(await config(out, "remote.s3-PUBLIC.annex-verified")).toBe("automatic");
      expect(await mainOf(bare)).toBe(before);
    }, 240_000);
  },
);

describe(`upload finalize and the sandbox push, on git-annex ${VERSION}`, () => {
  /** A user's clone of a staging-shaped dataset (`nemar-dev`), enabled as an upload would. */
  async function stagingClone(id: string): Promise<{ bare: string; out: string }> {
    const bare = await publishDataset(id, { recordedBucket: "nemar-dev" });
    const out = join(scratch.root, `clone-${id}`);
    const cloned = await inEnv(() =>
      cloneDataset(`https://github.com/nemarDatasets/${id}.git`, out),
    );
    expect(cloned.success, cloned.error).toBe(true);
    writeFileSync(join(out, "CHANGES"), "1.0.1\n");
    await sh(out, ["git", "add", "CHANGES"]);
    await sh(out, ["git", "commit", "-q", "-m", "change"]);
    return { bare, out };
  }

  const progress = (id: string, completed: UploadStep[] = []): UploadProgress => ({
    dataset_id: id,
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    files: {},
    completed_steps: completed,
  });

  /** `.nemar/config.json`'s `s3_config`, as a resumed upload reads it: the user can edit it. */
  const localInfo = (id: string, bucket: string): DatasetInfo => ({
    dataset_id: id,
    ssh_url: `git@github.com:nemarDatasets/${id}.git`,
    s3_prefix: id,
    github_url: `https://github.com/nemarDatasets/${id}`,
    upload_urls: {},
    s3_config: {
      bucket,
      region: REGION,
      public_url: `https://${bucket}.s3.${REGION}.amazonaws.com`,
    },
  });

  /** The test's environment plus the isolated CLI's account, for in-process API calls. */
  const withAccount = <T>(body: () => Promise<T>): Promise<T> => {
    const dir = cli.env().NEMAR_CONFIG_DIR as string;
    const saved = process.env.NEMAR_CONFIG_DIR;
    process.env.NEMAR_CONFIG_DIR = dir;
    return inEnv(body).finally(() => {
      if (saved === undefined) Reflect.deleteProperty(process.env, "NEMAR_CONFIG_DIR");
      else process.env.NEMAR_CONFIG_DIR = saved;
    });
  };

  test("the S3 step hands the push the nemar-s3 the backend names, never the local config's", async () => {
    const id = "nm099925";
    const { bare, out } = await stagingClone(id);
    const path = "sub-03/eeg/sub-03_task-rest_eeg.edf";
    mkdirSync(join(out, "sub-03", "eeg"), { recursive: true });
    writeFileSync(join(out, path), "recording three bytes\n");
    const before = objectsAt("nemar-dev", `${id}/objects/`).length;
    // The local config names another bucket; the backend's credentials name nemar-dev.
    const info = localInfo(id, "local-edited");
    info.s3_config.public_url = `https://nemar-dev.s3.${REGION}.amazonaws.com`;
    const steps = await withAccount(() =>
      runDataSteps(
        {
          absolutePath: out,
          options: { jobs: "2" },
          dataFiles: [{ path, size: 22 }],
          filesToUpload: [{ path, size: 22 }],
          uploadProgress: null,
          datasetInfo: info,
          coAuthorEnrichment: undefined,
          author: undefined,
        },
        { testEndpoint: standin.url },
      ),
    );
    expect(steps.status).toBe("ok");
    if (steps.status !== "ok") return;
    const nemarS3 = steps.value.expectedRemotes["nemar-s3"];
    expect(nemarS3?.fields.bucket).toBe("nemar-dev");
    expect(nemarS3?.bucket?.bucket).toBe("nemar-dev");
    expect(nemarS3?.bucket?.env?.AWS_ACCESS_KEY_ID).toBe(DUMMY_AWS.AWS_ACCESS_KEY_ID);
    expect(objectsAt("nemar-dev", `${id}/objects/`).length).toBe(before + 1);
    const step = await inEnv(() =>
      pushMetadata(out, steps.value.progress, steps.value.expectedRemotes),
    );
    expect(step.status).toBe("ok");
    expect(await mainOf(bare)).toBe(await mainOf(out));
    if (GATED) expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("verified");
  }, 180_000);

  test.skipIf(!GATED)(
    "a resumed upload whose local config names the recorded bucket is refused, and nemar-s3 is never vouched for",
    async () => {
      const id = "nm099926";
      // The clone's nemar-s3 records `elsewhere`, and so does the edited local config.
      const bare = await publishDataset(id, {
        recordedBucket: "elsewhere",
        backendBucket: "nemar",
      });
      const out = join(scratch.root, `clone-${id}`);
      const cloned = await inEnv(() =>
        cloneDataset(`https://github.com/nemarDatasets/${id}.git`, out),
      );
      expect(cloned.success, cloned.error).toBe(true);
      writeFileSync(join(out, "CHANGES"), "1.0.1\n");
      await sh(out, ["git", "add", "CHANGES"]);
      await sh(out, ["git", "commit", "-q", "-m", "change"]);
      const before = await mainOf(bare);
      const stored = objectsAt("elsewhere", `${id}/objects/`).length;
      const inNemar = objectsAt("nemar", `${id}/objects/`).length;
      // Resumed after the S3 step and the save. The `s3_upload` stamp is not taken on its own
      // word (#1934): step 9 opens the remote the BACKEND names to check sizes, and that is
      // where the recorded bucket is refused now, before anything is listed, copied or saved.
      const lines: string[] = [];
      const log = console.log;
      const write = process.stderr.write.bind(process.stderr);
      console.log = (...args: unknown[]) => {
        lines.push(args.join(" "));
      };
      process.stderr.write = ((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      const resumed = progress(id, ["tracking", "s3_upload", "dataset_save"]);
      let steps: Awaited<ReturnType<typeof runDataSteps>>;
      try {
        steps = await withAccount(() =>
          runDataSteps(
            {
              absolutePath: out,
              options: { jobs: "2" },
              dataFiles: [],
              filesToUpload: [],
              uploadProgress: resumed,
              datasetInfo: localInfo(id, "elsewhere"),
              coAuthorEnrichment: undefined,
              author: undefined,
            },
            { testEndpoint: standin.url },
          ),
        );
      } finally {
        console.log = log;
        process.stderr.write = write;
      }
      const text = lines.join("\n");
      // The data step is where it stops, with the refusal the push used to give: the remote is
      // named, left unverified and not vouched for. `runDataSteps` failing is what keeps the
      // command from reaching pushMetadata, so no metadata is pushed.
      expect(steps.status, text).toBe("fail");
      expect(text).toContain(
        "git-annex has not verified the special remote nemar-s3 (automatic), and NEMAR did not vouch for it",
      );
      expect(text).toContain("git remote remove nemar-s3");
      expect(text).not.toContain("size-checked");
      expect(standin.calls("ListObjectsV2").filter((c) => c.key === `${id}/objects/`)).toEqual([]);
      // And the push itself still refuses, as it did when it was the first to notice: with
      // nothing vouched for by this invocation, the remote stays unverified and git is not pushed.
      const pushed = await inEnv(() => pushMetadata(out, resumed, {}));
      expect(pushed.status).toBe("fail");
      expect(resumed.completed_steps).not.toContain("github_push");
      // Nothing was written to either bucket.
      expect(objectsAt("elsewhere", `${id}/objects/`).length).toBe(stored);
      expect(objectsAt("nemar", `${id}/objects/`).length).toBe(inNemar);
      expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("automatic");
      expect(await mainOf(bare)).toBe(before);
    },
    120_000,
  );

  test("the sandbox's saveAndPush vouches for the nemar-s3 it configured, and only it", async () => {
    const id = "nm099927";
    const { bare, out } = await stagingClone(id);
    writeFileSync(join(out, "README"), "sandbox\n");
    if (GATED) {
      // Without the expectation, the production defaults name the `nemar` bucket: refused.
      const refused = await inEnv(() => saveAndPush(out, "Sandbox upload"));
      expect(refused.ok).toBe(false);
      expect(await config(out, "remote.nemar-s3.annex-verified")).toBe("automatic");
    }
    const pushed = await inEnv(() =>
      saveAndPush(
        out,
        "Sandbox upload",
        undefined,
        expectedFromS3Config({ bucket: "nemar-dev", prefix: `${id}/objects`, region: REGION }),
      ),
    );
    expect(pushed.ok, pushed.ok ? "" : pushed.error).toBe(true);
    expect(await mainOf(bare)).toBe(await mainOf(out));
  }, 120_000);
});

describe(`normalize, a pipeline clone, on git-annex ${VERSION}`, () => {
  test("enables no remote the dataset marks autoenable, so its push is never stopped by one", async () => {
    const id = "on099928";
    const bare = await publishDataset(id, { extraRemote: true });
    const workDir = join(scratch.root, `normalize-${id}`);
    mkdirSync(workDir, { recursive: true });
    const plan = await inEnv(() =>
      planDatasetNormalization(id, {
        workDir,
        originUrl: `https://github.com/nemarDatasets/${id}.git`,
      }),
    );
    for (const name of ["nemar-s3", "s3-PUBLIC", "backup"]) {
      expect(await config(plan.datasetPath, `remote.${name}.annex-uuid`)).toBe("");
    }
    expect(plan.files).toEqual([]);
    const before = await sh(bare, ["git", "rev-parse", "git-annex"]);
    const result = await inEnv(() => normalizeDatasetRepo(plan, { push: true }));
    expect(result.pushed).toBe(true);
    expect(await sh(bare, ["git", "rev-parse", "git-annex"])).not.toBe(before);
    expect(existsSync(join(plan.datasetPath, ".git"))).toBe(true);
  }, 240_000);

  test("a refused push reads as one sentence, without a doubled period", async () => {
    const id = "on099930";
    await publishDataset(id);
    const workDir = join(scratch.root, `normalize-${id}`);
    mkdirSync(workDir, { recursive: true });
    const plan = await inEnv(() =>
      planDatasetNormalization(id, {
        workDir,
        originUrl: `https://github.com/nemarDatasets/${id}.git`,
      }),
    );
    // An unverified special remote NEMAR expects nothing of, named only in git's config from the
    // environment, so the push is refused by NEMAR's check on any git-annex version.
    const ghost = {
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_2: "remote.ghost.annex-verified",
      GIT_CONFIG_VALUE_2: "manual",
    };
    const saved = { ...env };
    Object.assign(env, ghost);
    let message = "";
    try {
      await inEnv(() => normalizeDatasetRepo(plan, { push: true }));
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    } finally {
      for (const key of Object.keys(ghost)) Reflect.deleteProperty(env, key);
      Object.assign(env, saved);
    }
    expect(message).toContain("special remote ghost (manual)");
    expect(message).toContain("Then re-run. Any content is already in S3");
    expect(message).not.toContain("..");
  }, 240_000);
});
