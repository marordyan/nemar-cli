/**
 * CI TIER: unit-pure. The upload data steps run in process with real git-annex and
 * loopback S3 and API stand-ins. The dataset's GitHub URL resolves to a bare local repository.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import {
  type S3Credentials,
  type S3RemoteConfig,
  awsCredentialEnv,
  configureS3Remote,
} from "../src/lib/git-annex/s3-remote";
import { runDataSteps } from "../src/lib/upload/data-steps";
import {
  initDirectoryRemote,
  makeScratch,
  newDatasetRepo,
  run,
  writeFile,
} from "./helpers/annex-repo";
import { gitAnnexGate } from "./helpers/git-annex-gate";
import { type IsolatedCli, startIsolatedCli } from "./helpers/isolated-cli";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const HAVE_GIT_ANNEX = gitAnnexGate("test/upload-resume-adopt-uuid.test.ts");
const BUCKET = "nemar";
const REGION = "us-east-2";
const REMOTE = "nemar-s3";
const FILES = [
  { path: "sub-01/eeg/sub-01_task-rest_eeg.edf", content: "interrupted recording\n" },
  { path: "sub-02/eeg/sub-02_task-rest_eeg.edf", content: "another recording\n" },
];
const CREDENTIALS: S3Credentials = {
  accessKeyId: "ASIATESTDUMMY000012",
  secretAccessKey: "dummySecretAccessKeyForAdoption",
  sessionToken: "dummy-upload-session",
};
const MOVED = "nm099935";
/** Stored under `prepublish/`, with the marker the server writes there. */
const STAGED = "nm099936";
/** How many credentials {@link MOVED} was answered. */
let moves = 0;
let scratch: ReturnType<typeof makeScratch>;
let standin: S3Standin;
let cli: IsolatedCli;
let env: Record<string, string>;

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

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run(["git", ...args], cwd, { env: awsCredentialEnv(CREDENTIALS) });
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
}

function s3Config(id: string): S3RemoteConfig {
  return {
    name: REMOTE,
    bucket: BUCKET,
    region: REGION,
    prefix: `${id}/objects`,
    publicUrl: `https://${BUCKET}.s3.${REGION}.amazonaws.com`,
    testEndpoint: standin.url,
  };
}

async function uploadTree(name: string, id: string): Promise<string> {
  const repo = await newDatasetRepo(scratch.root, name);
  await git(repo, "remote", "add", "origin", `https://github.com/nemarDatasets/${id}.git`);
  for (const { path, content } of FILES) writeFile(repo, path, content);
  return repo;
}

async function interruptUpload(id: string) {
  const bare = join(scratch.root, "origins", `${id}.git`);
  await git(scratch.root, "init", "-q", "--bare", "-b", "main", bare);
  const repo = await uploadTree("interrupted", id);
  const config = s3Config(id);
  const result = await configureS3Remote(repo, config, CREDENTIALS);
  expect(result.success, result.error).toBe(true);
  await git(repo, "annex", "add", FILES[0].path);
  await git(repo, "annex", "copy", "--to", REMOTE, "--", FILES[0].path);
  const uuid = await git(repo, "config", `remote.${REMOTE}.annex-uuid`);
  const key = await git(repo, "annex", "lookupkey", FILES[0].path);
  const marker = `${config.prefix}/annex-uuid`;
  expect(new TextDecoder().decode(standin.current(BUCKET, marker)?.data).trim()).toBe(uuid);
  expect(standin.versions(BUCKET, marker)).toHaveLength(1);
  expect(standin.current(BUCKET, `${config.prefix}/${key}`)).toBeDefined();
  return { bare, repo, config, uuid, key, marker };
}

function resume(repo: string, id: string) {
  const files = FILES.map(({ path, content }) => ({ path, size: Buffer.byteLength(content) }));
  return runDataSteps(
    {
      absolutePath: repo,
      options: { jobs: "2" },
      dataFiles: files,
      filesToUpload: files,
      uploadProgress: null,
      datasetInfo: {
        dataset_id: id,
        ssh_url: `git@github.com:nemarDatasets/${id}.git`,
        s3_prefix: id,
        github_url: `https://github.com/nemarDatasets/${id}`,
        upload_urls: {},
        s3_config: { bucket: BUCKET, region: REGION, public_url: s3Config(id).publicUrl },
      },
      coAuthorEnrichment: undefined,
      author: undefined,
    },
    { testEndpoint: standin.url },
  );
}

async function expectStoredFiles(repo: string, prefix: string) {
  for (const { path, content } of FILES) {
    const key = await git(repo, "annex", "lookupkey", path);
    expect(new TextDecoder().decode(standin.current(BUCKET, `${prefix}/${key}`)?.data)).toBe(
      content,
    );
  }
}

describe.skipIf(!HAVE_GIT_ANNEX)("adopting the S3 remote of an interrupted upload", () => {
  beforeAll(() => {
    scratch = makeScratch("upload-resume-adopt-uuid");
    mkdirSync(join(scratch.root, "origins"));
    standin = startS3Standin({ region: REGION });
    cli = startIsolatedCli(({ method, path }) => {
      const id = /^\/datasets\/(nm09993[0-6])\/upload-credentials$/.exec(path)?.[1];
      if (!id || method !== "POST") return new Response(null, { status: 404 });
      return Response.json({
        credentials: {
          access_key_id: CREDENTIALS.accessKeyId,
          secret_access_key: CREDENTIALS.secretAccessKey,
          session_token: CREDENTIALS.sessionToken,
          // nm099935: a lease about to expire, and then one for another place.
          expiration: new Date(
            Date.now() + (id === MOVED && moves++ === 0 ? 5 * 60_000 : 2 * 3600_000),
          ).toISOString(),
        },
        s3: {
          bucket: BUCKET,
          region: REGION,
          prefix: `${id === STAGED || (id === MOVED && moves > 1) ? "prepublish/" : ""}${id}/objects`,
        },
      });
    });
    const configDir = cli.env().NEMAR_CONFIG_DIR as string;
    const apiUrl = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")).accounts.root
      .apiUrl;
    env = {
      HOME: scratch.root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${join(scratch.root, "origins")}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/nemarDatasets/",
      GIT_CONFIG_KEY_1: "annex.security.allowed-ip-addresses",
      GIT_CONFIG_VALUE_1: "127.0.0.1",
      NEMAR_CONFIG_DIR: configDir,
      [API_URL_OVERRIDE_ENV]: apiUrl,
      NEMAR_TEST_S3_ENDPOINT: standin.url,
      AWS_EC2_METADATA_DISABLED: "true",
    };
  });

  afterAll(() => {
    cli.stop();
    standin.stop();
    scratch.cleanup();
  });

  test(
    "real initremote adopts the marker and reuses the already copied key",
    () =>
      inEnv(async () => {
        const id = "nm099930";
        const { config, uuid, key, marker } = await interruptUpload(id);
        const fresh = await uploadTree("fresh-configure", id);
        const setup = await configureS3Remote(fresh, config, CREDENTIALS, undefined, {
          adoptUuid: uuid,
        });
        expect(setup.success, setup.error).toBe(true);
        expect(await git(fresh, "config", `remote.${REMOTE}.annex-uuid`)).toBe(uuid);
        if (
          Bun.spawnSync(["git", "annex", "verifyremote", "--help"], {
            stdout: "ignore",
            stderr: "ignore",
          }).success
        ) {
          expect(await git(fresh, "config", `remote.${REMOTE}.annex-verified`)).toBe("verified");
        } else {
          console.log(
            `[upload-resume-adopt-uuid] git-annex ${await git(fresh, "annex", "version", "--raw")} has no verification gate; verification-state assertion skipped`,
          );
        }
        await git(fresh, "annex", "add", ...FILES.map(({ path }) => path));
        await git(fresh, "annex", "copy", "--to", REMOTE, "--", ...FILES.map(({ path }) => path));
        await expectStoredFiles(fresh, config.prefix);
        expect(standin.versions(BUCKET, `${config.prefix}/${key}`)).toHaveLength(1);
        expect(standin.versions(BUCKET, marker)).toHaveLength(1);
        expect(
          standin.log
            .filter((e) => e.bucket === BUCKET && e.key === marker && /put|delete|copy/i.test(e.op))
            .map((e) => e.op),
        ).toEqual(["PutObject"]);
      }),
    120_000,
  );

  test.each([
    { label: "no refs", id: "nm099931", main: false },
    { label: "a main commit only", id: "nm099932", main: true },
  ])(
    "a fresh upload adopts the marker with $label on origin",
    ({ id, main }) =>
      inEnv(async () => {
        const { bare, repo, config, uuid, marker } = await interruptUpload(id);
        if (main) {
          await git(repo, "commit", "-qm", "Record main without the annex branch");
          await git(repo, "push", "origin", "HEAD:refs/heads/main");
        }
        expect(await git(bare, "for-each-ref", "--format=%(refname)")).toBe(
          main ? "refs/heads/main" : "",
        );
        const fresh = await uploadTree("fresh-upload", id);
        const result = await resume(fresh, id);
        expect(result.status).toBe("ok");
        expect(await git(fresh, "config", `remote.${REMOTE}.annex-uuid`)).toBe(uuid);
        await expectStoredFiles(fresh, config.prefix);
        expect(standin.versions(BUCKET, marker)).toHaveLength(1);
      }),
    120_000,
  );

  test(
    "a different uuid on origin refuses the upload with the manual procedure",
    () =>
      inEnv(async () => {
        const id = "nm099933";
        const { bare, config, uuid, marker } = await interruptUpload(id);
        const recorded = await uploadTree("recorded-remote", id);
        await initDirectoryRemote(scratch.root, recorded, REMOTE);
        const otherUuid = await git(recorded, "config", `remote.${REMOTE}.annex-uuid`);
        expect(otherUuid).not.toBe(uuid);
        await git(recorded, "push", "origin", "git-annex");
        const fresh = await uploadTree("refused-upload", id);
        const keys = standin.keys(BUCKET, config.prefix).sort();
        const versions = standin.versions(BUCKET, marker);
        let stderr = "";
        const write = process.stderr.write;
        process.stderr.write = ((chunk: string | Uint8Array) => {
          stderr += String(chunk);
          return true;
        }) as typeof process.stderr.write;
        try {
          expect((await resume(fresh, id)).status, stderr).toBe("fail");
        } finally {
          process.stderr.write = write;
        }
        expect(stderr).toContain(`bucket ${uuid}; branch ${otherUuid}.`);
        expect(stderr).toContain("Delete nothing.");
        expect(stderr).toContain("git annex initremote nemar-s3");
        expect(stderr).toContain(`uuid=${uuid}, then git push origin git-annex, then re-run.`);
        expect(standin.keys(BUCKET, config.prefix).sort()).toEqual(keys);
        expect(standin.versions(BUCKET, marker)).toEqual(versions);
      }),
    120_000,
  );

  test(
    "an upload whose renewed credentials name another place stops before it sends a file",
    () =>
      inEnv(async () => {
        await git(
          scratch.root,
          ...["init", "-q", "--bare", "-b", "main", join(scratch.root, "origins", `${MOVED}.git`)],
        );
        const fresh = await uploadTree("moved-storage", MOVED);
        const lines: string[] = [];
        const write = process.stderr.write;
        const log = console.log;
        process.stderr.write = ((chunk: string | Uint8Array) => {
          lines.push(String(chunk));
          return true;
        }) as typeof process.stderr.write;
        console.log = (...args) => lines.push(args.map(String).join(" "));
        try {
          expect((await resume(fresh, MOVED)).status).toBe("fail");
        } finally {
          process.stderr.write = write;
          console.log = log;
        }
        expect(moves).toBe(2);
        expect(lines.join("\n")).toContain("the dataset's storage moved from");
        expect(standin.keys(BUCKET, `${MOVED}/`)).toEqual([`${MOVED}/objects/annex-uuid`]);
        expect(standin.keys(BUCKET, "prepublish/")).toEqual([]);
      }),
    120_000,
  );

  test(
    "an unreadable origin stops an upload to staged storage, where a guess could only be refused",
    () =>
      inEnv(async () => {
        const marker = `prepublish/${STAGED}/objects/annex-uuid`;
        standin.putObject(BUCKET, marker, new TextEncoder().encode(crypto.randomUUID()));
        const fresh = await uploadTree("staged-unreadable-origin", STAGED);
        let stderr = "";
        const write = process.stderr.write;
        const warn = console.warn;
        process.stderr.write = ((chunk: string | Uint8Array) => {
          stderr += String(chunk);
          return true;
        }) as typeof process.stderr.write;
        console.warn = () => {};
        try {
          expect((await resume(fresh, STAGED)).status).toBe("fail");
        } finally {
          process.stderr.write = write;
          console.warn = warn;
        }
        expect(stderr).toContain("origin's git-annex branch could not be fetched or merged");
        expect(stderr).toContain(`${STAGED}.git' does not appear to be a git repository`);
        expect(standin.keys(BUCKET, `prepublish/${STAGED}/`)).toEqual([marker]);
      }),
    120_000,
  );

  test(
    "an unreadable origin warns with the Git error and the upload continues",
    () =>
      inEnv(async () => {
        const id = "nm099934";
        const fresh = await uploadTree("unreadable-origin", id);
        const warnings: string[] = [];
        const warn = console.warn;
        console.warn = (...args) => {
          warnings.push(args.map(String).join(" "));
          warn(...args);
        };
        try {
          expect((await resume(fresh, id)).status).toBe("ok");
        } finally {
          console.warn = warn;
        }
        const preflightWarning = warnings.find((warning) =>
          warning.includes("origin's git-annex branch could not be fetched or merged"),
        );
        expect(preflightWarning).toContain(`${id}.git' does not appear to be a git repository`);
      }),
    120_000,
  );
});
