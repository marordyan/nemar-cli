/**
 * After the remote is set up, an upload or a push sends S3 nothing but object writes and listings
 * of the dataset's own prefix (#941, #1934): no HEAD and no `fsck` against the remote. Whether a
 * file is at the remote is answered by the listing, for every annexed key with or without local
 * content, so a credential that may list only its own prefix is enough.
 *
 * Each run is read from the S3 stand-in's own log, from the first request after the remote was
 * set up to the last: it may not hold a HeadObject, a ListObjectsV2 without the dataset's prefix,
 * or a request for anything outside that prefix (a bucket-level request included). The same runs
 * then go through with HeadObject answering 403 and a list without a prefix answering 403, which
 * is what a session without an unconditional `s3:ListBucket` may get. Setting the remote up under
 * those answers is not tested here.
 *
 * Upload steps 9 to 11 run in this process (`runDataSteps`, the production remote pointed at the
 * local S3 stand-in through `testEndpoint`); `nemar dataset push` runs as the real CLI entry point
 * in a child whose environment is built from nothing. The backend is a local Bun.serve stand-in,
 * GitHub's `nemarDatasets` URLs are rewritten to local bare repositories, and the ids name nothing
 * real.
 *
 * CI TIER: unit-pure. Real git and git-annex against loopback stand-ins; no live backend, no
 * database and no network beyond loopback.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { requestUploadCredentials } from "../src/lib/api/data";
import {
  type UploadProgress,
  readUploadProgress,
  retainTrackingAfterSuccess,
} from "../src/lib/upload-progress";
import { runDataSteps } from "../src/lib/upload/data-steps";
import type { UploadFileEntry } from "../src/lib/upload/transfer";
import type { DatasetInfo } from "../src/lib/upload/types";
import { makeScratch } from "./helpers/annex-repo";
import { type IsolatedCli, type RecordedRequest, startIsolatedCli } from "./helpers/isolated-cli";
import { type S3Standin, type StandinLogEntry, startS3Standin } from "./scrub/helpers/s3-standin";

const VERSION = new TextDecoder()
  .decode(Bun.spawnSync(["git", "annex", "version", "--raw"]).stdout)
  .trim();
console.log(`[upload-copy-request-shape] git-annex ${VERSION}`);

const REGION = "us-east-2";
const BUCKET = "nemar-dev";
const DUMMY_AWS = {
  AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000004",
  AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForRequestShape",
};

const scratch = makeScratch("upload-copy-request-shape");
let standin: S3Standin;
let cli: IsolatedCli;
let env: Record<string, string>;
/** What the backend names as a dataset's prefix, when not `<id>/objects`. */
const NAMED_PREFIX = new Map<string, string>();

function apiAnswer(req: RecordedRequest): Response {
  const match = /^\/datasets\/(nm\d{6})(\/.*)?$/.exec(req.path);
  const id = match?.[1];
  if (!id) return Response.json({ error: "not stood in" }, { status: 404 });
  const rest = match?.[2] ?? "";
  if (req.method === "GET" && rest === "") {
    return Response.json({
      dataset: {
        dataset_id: id,
        name: "A request-shape dataset",
        github_repo: `nemarDatasets/${id}`,
        visibility: "private",
        status: "active",
      },
    });
  }
  if (req.method === "POST" && rest === "/upload-credentials") {
    return Response.json({
      credentials: {
        access_key_id: DUMMY_AWS.AWS_ACCESS_KEY_ID,
        secret_access_key: DUMMY_AWS.AWS_SECRET_ACCESS_KEY,
        session_token: "dummy-session-token",
        expiration: new Date(Date.now() + 2 * 3600_000).toISOString(),
      },
      s3: {
        bucket: BUCKET,
        region: REGION,
        prefix: NAMED_PREFIX.get(id) ?? `${id}/objects`,
      },
    });
  }
  return Response.json({ error: "not stood in" }, { status: 404 });
}

async function sh(cwd: string, args: string[]): Promise<string> {
  const p = spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** The real CLI, in `cwd`. */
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

/**
 * Run `body` in this process with the test's environment and the isolated CLI's account, and
 * collect what it prints through console.log and to stderr (ora writes there).
 */
async function inProcess<T>(body: () => Promise<T>): Promise<{ value: T; text: string }> {
  const all = { ...env, NEMAR_CONFIG_DIR: cli.env().NEMAR_CONFIG_DIR as string };
  const saved = { ...process.env };
  Object.assign(process.env, all);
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
  try {
    return { value: await body(), text: lines.join("\n") };
  } finally {
    console.log = log;
    process.stderr.write = write;
    for (const key of Object.keys(all)) {
      if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = saved[key];
    }
  }
}

beforeAll(() => {
  standin = startS3Standin({ region: REGION });
  cli = startIsolatedCli(apiAnswer);
  const home = join(scratch.root, "home");
  const bin = join(scratch.root, "bin");
  for (const dir of [home, bin, join(scratch.root, "tmp"), join(scratch.root, "gh")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'gh version 2.80.0 (stand-in)'\n");
  chmodSync(join(bin, "gh"), 0o755);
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
    // Any S3 request that is not NEMAR's own reaches the stand-in, never AWS.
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

const info = (id: string): DatasetInfo => ({
  dataset_id: id,
  ssh_url: `git@github.com:nemarDatasets/${id}.git`,
  s3_prefix: id,
  github_url: `https://github.com/nemarDatasets/${id}`,
  upload_urls: {},
  s3_config: {
    bucket: BUCKET,
    region: REGION,
    public_url: `https://${BUCKET}.s3.${REGION}.amazonaws.com`,
  },
});

/** A new dataset repository with `origin` at its (rewritten) nemarDatasets URL, nothing annexed. */
async function newDataset(id: string): Promise<{ dir: string; bare: string }> {
  const bare = join(scratch.root, "gh", `${id}.git`);
  await sh(scratch.root, ["git", "init", "-q", "--bare", "-b", "main", bare]);
  const dir = join(scratch.root, `work-${id}`);
  mkdirSync(dir, { recursive: true });
  await sh(dir, ["git", "init", "-q", "-b", "main"]);
  await sh(dir, ["git", "annex", "init", "-q", "work"]);
  await sh(dir, ["git", "remote", "add", "origin", `https://github.com/nemarDatasets/${id}.git`]);
  writeFileSync(
    join(dir, "dataset_description.json"),
    `${JSON.stringify({ Name: "A request-shape dataset", BIDSVersion: "1.9.0" })}\n`,
  );
  await sh(dir, ["git", "add", "dataset_description.json"]);
  await sh(dir, ["git", "commit", "-q", "-m", "description"]);
  return { dir, bare };
}

function writeData(dir: string, files: Record<string, number>): UploadFileEntry[] {
  return Object.entries(files).map(([path, size]) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), `${path}:`.padEnd(size, "x").slice(0, size));
    return { path, size, type: "data" as const, mtimeMs: statSync(join(dir, path)).mtimeMs };
  });
}

/** Upload steps 9 to 11 over `dataFiles`, of which `filesToUpload` are new to this run. */
async function upload(
  dir: string,
  id: string,
  dataFiles: UploadFileEntry[],
  filesToUpload: UploadFileEntry[],
  uploadProgress: UploadProgress | null,
) {
  const { value, text } = await inProcess(() =>
    runDataSteps(
      {
        absolutePath: dir,
        options: { jobs: "2" },
        dataFiles,
        filesToUpload,
        uploadProgress,
        datasetInfo: info(id),
        coAuthorEnrichment: undefined,
        author: undefined,
      },
      { testEndpoint: standin.url },
    ),
  );
  return { status: value.status, text };
}

/** The first upload of `files`, which sets the remote up and must complete. */
async function uploaded(id: string, files: Record<string, number>) {
  const { dir, bare } = await newDataset(id);
  const dataFiles = writeData(dir, files);
  const first = await upload(dir, id, dataFiles, dataFiles, null);
  expect(first.status, first.text).toBe("ok");
  return { dir, bare, dataFiles };
}

const objectKey = async (dir: string, id: string, path: string): Promise<string> =>
  `${id}/objects/${await sh(dir, ["git", "annex", "lookupkey", path])}`;

const deleteObject = async (key: string) => {
  const gone = await fetch(`${standin.url}/${BUCKET}/${key}`, { method: "DELETE" });
  expect(gone.status).toBeLessThan(300);
  expect(standin.current(BUCKET, key)).toBeUndefined();
};

/** The location log's answer for the remote, every annexed file whatever its local content. */
const recordedAtRemote = async (dir: string) =>
  (await sh(dir, ["git", "annex", "find", "--include", "*", "--in", "nemar-s3"]))
    .split("\n")
    .filter(Boolean)
    .sort();

const RECORDED = "sub-01/eeg/recorded.edf";
const SHORT = "sub-01/eeg/short.edf";
const LOST = "sub-01/eeg/lost.edf";
const NOT_HERE = "sub-01/eeg/not-here.edf";
const PENDING = "sub-02/eeg/pending.edf";

/**
 * An uploaded dataset with one file of each kind the copy path decides about: recorded and whole
 * at the remote, recorded with a shorter object at the remote, recorded with no object at the
 * remote (content here for both), recorded and whole with no content here, and a new file the log
 * does not record. The pending file is written and returned, not annexed.
 */
async function mixed(id: string) {
  const made = await uploaded(id, {
    [RECORDED]: 4096,
    [SHORT]: 3000,
    [LOST]: 2048,
    [NOT_HERE]: 1500,
  });
  standin.putObject(BUCKET, await objectKey(made.dir, id, SHORT), new Uint8Array(1000));
  await deleteObject(await objectKey(made.dir, id, LOST));
  await sh(made.dir, ["git", "annex", "drop", "--force", "--", NOT_HERE]);
  expect(await sh(made.dir, ["git", "annex", "find", "--not", "--in", "here"])).toBe(NOT_HERE);
  // What a finished upload leaves behind: the tracking stamp alone, so the remote is listed again.
  expect(retainTrackingAfterSuccess(made.dir)).toBe(true);
  const added = writeData(made.dir, { [PENDING]: 2500 });
  return { ...made, added };
}

/** Every request the stand-in logged from position `from` on: what one run sent. */
const since = (from: number): StandinLogEntry[] => standin.log.slice(from);

/** One run's requests by operation, printed so the report can quote it. */
function countsOf(label: string, entries: StandinLogEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of entries) counts[e.op] = (counts[e.op] ?? 0) + 1;
  console.log(`[upload-copy-request-shape] ${label}: ${JSON.stringify(counts)}`);
  return counts;
}

/**
 * The shape this file pins: no HeadObject, every listing carries the dataset's prefix, and no
 * request names anything outside it. Each check lists the offending requests, so a failure names
 * them.
 */
function expectOwnPrefixOnly(id: string, entries: StandinLogEntry[]): void {
  const own = `${id}/objects/`;
  const said = (e: StandinLogEntry) => `${e.op} ${e.bucket}/${e.key} (${e.status})`;
  expect(entries.filter((e) => e.op === "HeadObject").map(said)).toEqual([]);
  const listings = entries.filter((e) => e.op === "ListObjectsV2");
  expect(listings.length).toBeGreaterThan(0);
  expect(listings.filter((e) => !e.key.startsWith(own)).map(said)).toEqual([]);
  expect(entries.filter((e) => e.bucket !== BUCKET || !e.key.startsWith(own)).map(said)).toEqual(
    [],
  );
}

/** HeadObject answers 403 for every key, and a list with no prefix answers 403. */
function prefixOnlyCredential(): void {
  standin.inject("HeadObject", { status: 403, code: "AccessDenied" });
  standin.inject("ListObjectsV2", { status: 403, code: "AccessDenied", key: "" });
}

/** The objects of the mixed dataset are whole at the remote, and every file is recorded there. */
async function expectWhole(dir: string, id: string): Promise<void> {
  for (const [path, size] of [
    [RECORDED, 4096],
    [SHORT, 3000],
    [LOST, 2048],
    [NOT_HERE, 1500],
    [PENDING, 2500],
  ] as const) {
    expect({
      path,
      size: standin.current(BUCKET, await objectKey(dir, id, path))?.data.length,
    }).toEqual({ path, size });
  }
  expect(await recordedAtRemote(dir)).toEqual([LOST, NOT_HERE, RECORDED, SHORT, PENDING].sort());
}

describe(`after the remote is set up, the copy path asks S3 only for objects and its own prefix, on git-annex ${VERSION}`, () => {
  test("the environment reaches no real host", () => {
    expect(env[API_URL_OVERRIDE_ENV]).toStartWith("http://localhost:");
    expect(standin.url).toStartWith("http://127.0.0.1:");
  });

  for (const credential of ["full", "prefix-only"] as const) {
    test(`an upload of pending, recorded, short, lost and not-here files, ${credential} credential`, async () => {
      const id = credential === "full" ? "nm099910" : "nm099911";
      const { dir, dataFiles, added } = await mixed(id);
      if (credential === "prefix-only") prefixOnlyCredential();
      const from = standin.log.length;
      try {
        const run = await upload(dir, id, [...dataFiles, ...added], added, readUploadProgress(dir));
        const requests = since(from);
        countsOf(`upload, ${credential} credential`, requests);
        expectOwnPrefixOnly(id, requests);
        expect(run.status, run.text).toBe("ok");
      } finally {
        standin.clearFaults();
      }
      await expectWhole(dir, id);
    }, 240_000);

    test(`a push of pending, recorded, short, lost and not-here files, ${credential} credential`, async () => {
      const id = credential === "full" ? "nm099912" : "nm099913";
      const { dir, bare } = await mixed(id);
      await sh(dir, ["git", "annex", "add", PENDING]);
      await sh(dir, ["git", "commit", "-q", "-m", "Add sub-02"]);
      if (credential === "prefix-only") prefixOnlyCredential();
      const from = standin.log.length;
      try {
        const r = await nemar(dir, ["dataset", "push"]);
        const requests = since(from);
        countsOf(`push, ${credential} credential`, requests);
        expectOwnPrefixOnly(id, requests);
        expect(r.code, r.log).toBe(0);
      } finally {
        standin.clearFaults();
      }
      await expectWhole(dir, id);
      const main = (repo: string) => sh(repo, ["git", "rev-parse", "main"]);
      expect(await main(bare)).toBe(await main(dir));
    }, 240_000);
  }
});

describe(`the backend names the place the data goes, on git-annex ${VERSION}`, () => {
  // MUTATION: `${id}/objects` instead of `creds.s3.prefix` in openS3Remote or in the push.
  test("a prefix under prepublish/ is the remote's, and every write and listing is under it", async () => {
    const id = "nm099931";
    const own = `prepublish/${id}/objects/`;
    // The trailing slash is a form the server may send; the CLI uses one form.
    NAMED_PREFIX.set(id, own);
    // The server writes the marker of a staged prefix before it answers credentials for it.
    const uuid = crypto.randomUUID();
    standin.putObject(BUCKET, `${own}annex-uuid`, new TextEncoder().encode(uuid));
    const outside = (entries: StandinLogEntry[]) =>
      entries
        .filter((e) => (e.op === "PutObject" || e.op === "ListObjectsV2") && !e.key.startsWith(own))
        .map((e) => `${e.op} ${e.key}`);
    const answered = await inProcess(() => requestUploadCredentials(id));
    expect(answered.value.s3.prefix).toBe(`prepublish/${id}/objects`);
    const { dir, bare } = await newDataset(id);
    const first = writeData(dir, { "sub-01/eeg/a.edf": 4096 });

    let from = standin.log.length;
    const run = await upload(dir, id, first, first, null);
    expect(run.status, run.text).toBe("ok");
    expect(outside(since(from))).toEqual([]);
    const remoteLog = await sh(dir, ["git", "show", "git-annex:remote.log"]);
    expect(remoteLog).toContain(` fileprefix=${own} `);
    expect(remoteLog).toStartWith(`${uuid} `);
    const key = await sh(dir, ["git", "annex", "lookupkey", "sub-01/eeg/a.edf"]);
    expect(standin.current(BUCKET, `${own}${key}`)?.data.length).toBe(4096);

    writeData(dir, { "sub-02/eeg/b.edf": 2500 });
    await sh(dir, ["git", "annex", "add", "sub-02/eeg/b.edf"]);
    await sh(dir, ["git", "commit", "-q", "-m", "Add sub-02"]);
    from = standin.log.length;
    const pushed = await nemar(dir, ["dataset", "push"]);
    expect(pushed.code, pushed.log).toBe(0);
    const requests = since(from);
    expect(requests.filter((e) => e.op === "PutObject")).toHaveLength(1);
    expect(requests.filter((e) => e.op === "ListObjectsV2").length).toBeGreaterThan(0);
    expect(outside(requests)).toEqual([]);
    expect(await sh(bare, ["git", "rev-parse", "main"])).toBe(
      await sh(dir, ["git", "rev-parse", "main"]),
    );
  }, 240_000);

  test("another dataset's prefix stops the upload: no request to S3, and no advice to run it again", async () => {
    const id = "nm099932";
    NAMED_PREFIX.set(id, "nm099900/objects");
    const { dir } = await newDataset(id);
    const files = writeData(dir, { "sub-01/eeg/a.edf": 4096 });
    const from = standin.log.length;
    const run = await upload(dir, id, files, files, null);
    expect(run.status).toBe("fail");
    expect(since(from)).toEqual([]);
    expect(run.text).toContain("which is not this dataset's storage. Update the NEMAR CLI (");
    expect(run.text).toContain(`write to support@nemar.org about ${id}`);
    expect(run.text).not.toContain("Re-run the command");
  }, 60_000);
});

describe(`recorded files are judged by the listing alone, on git-annex ${VERSION}`, () => {
  const A = "sub-01/eeg/a.edf";
  const B = "sub-01/eeg/b.edf";
  const C = "sub-01/eeg/c.edf";

  test("3 recorded files, 1 lost with its content here: sent again, and the run completes", async () => {
    const id = "nm099914";
    const { dir, dataFiles } = await uploaded(id, { [A]: 4096, [B]: 3000, [C]: 2048 });
    const lost = await objectKey(dir, id, B);
    await deleteObject(lost);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const from = standin.log.length;
    const run = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const requests = since(from);
    countsOf("one lost, content here", requests);
    expectOwnPrefixOnly(id, requests);
    expect(run.status, run.text).toBe("ok");
    expect(requests.filter((e) => e.op === "PutObject").map((e) => e.key)).toEqual([lost]);
    expect(standin.current(BUCKET, lost)?.data.length).toBe(3000);
    expect(run.text).toContain("1 file recorded at the remote but not there was sent again");
    expect(await recordedAtRemote(dir)).toEqual([A, B, C]);
  }, 240_000);

  test("3 recorded files, 1 lost with no content here: incomplete, and the file is named", async () => {
    const id = "nm099915";
    const { dir, dataFiles } = await uploaded(id, { [A]: 4096, [B]: 3000, [C]: 2048 });
    await deleteObject(await objectKey(dir, id, B));
    await sh(dir, ["git", "annex", "drop", "--force", "--", B]);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const from = standin.log.length;
    const run = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const requests = since(from);
    countsOf("one lost, no content here", requests);
    expectOwnPrefixOnly(id, requests);
    expect(run.status, run.text).toBe("fail");
    expect(run.text).toContain("S3 upload incomplete: 1 of 3 annexed data files");
    expect(run.text).toContain(B);
    expect(run.text).toContain(
      "The listing of the S3 remote does not show 1 of the missing files at the size its annex key declares.",
    );
    expect(run.text).toContain(
      "1 of the missing files has no content in this repository, so it cannot be uploaded from here.",
    );
    // The verdict says once, in either phrasing, that the content is not here: the fetch line,
    // which also says what to do. The withdrawal line and the listing line do not say it again.
    const verdict = run.text.slice(run.text.indexOf("S3 upload incomplete"));
    const saidNotHere = (phrase: string) => verdict.split(phrase).length - 1;
    expect(
      saidNotHere("content is not in this repository") +
        saidNotHere("no content in this repository"),
    ).toBe(1);
    expect(verdict).toContain("1 file withdrawn from the location log was not sent.");
    expect(run.text).toContain("Get the content from another copy of the dataset");
    expect(run.text).not.toContain("fsck");
    expect(requests.filter((e) => e.op === "PutObject")).toEqual([]);
    // The withdrawal stays: the log no longer claims the lost object.
    expect(await recordedAtRemote(dir)).toEqual([A, C]);
  }, 240_000);

  test("only recorded files, all present: no write, and one or two listings", async () => {
    const id = "nm099916";
    const { dir, dataFiles } = await uploaded(id, { [A]: 4096, [B]: 3000, [C]: 2048 });
    await sh(dir, ["git", "annex", "drop", "--force", "--", C]);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const from = standin.log.length;
    const run = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const requests = since(from);
    const counts = countsOf("all recorded and present", requests);
    expectOwnPrefixOnly(id, requests);
    expect(run.status, run.text).toBe("ok");
    const writes = requests.filter((e) => !["ListObjectsV2", "GetObject"].includes(e.op));
    expect(writes.map((e) => `${e.op} ${e.key}`)).toEqual([]);
    expect(counts.ListObjectsV2).toBeGreaterThanOrEqual(1);
    expect(counts.ListObjectsV2).toBeLessThanOrEqual(2);
    expect(run.text).toContain("All 3 data files are already at the S3 remote");
    expect(run.text).toContain("3 files size-checked against a listing of the remote");
  }, 240_000);

  for (const chunks of ["complete", "partial"] as const) {
    test(`a recorded file stored as a ${chunks} chunk set: ${chunks === "complete" ? "present, nothing sent" : "absent, sent again"}`, async () => {
      const id = chunks === "complete" ? "nm099917" : "nm099918";
      const { dir, dataFiles } = await uploaded(id, { [A]: 4096, [B]: 3000 });
      // A chunked special remote stores a key as `<fields>-S<chunk size>-C<n>--<name>`: 3,000
      // bytes at 1,024 a chunk are three chunks, the last one 952 bytes.
      const plain = await objectKey(dir, id, B);
      const bare = plain.slice(`${id}/objects/`.length);
      const split = bare.indexOf("--");
      const chunk = (n: number) =>
        `${id}/objects/${bare.slice(0, split)}-S1024-C${n}${bare.slice(split)}`;
      await deleteObject(plain);
      const sizes = chunks === "complete" ? [1024, 1024, 952] : [1024, 1024];
      sizes.forEach((size, i) => standin.putObject(BUCKET, chunk(i + 1), new Uint8Array(size)));
      expect(retainTrackingAfterSuccess(dir)).toBe(true);
      const from = standin.log.length;
      const run = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
      const requests = since(from);
      countsOf(`${chunks} chunk set`, requests);
      expectOwnPrefixOnly(id, requests);
      expect(run.status, run.text).toBe("ok");
      const puts = requests.filter((e) => e.op === "PutObject").map((e) => e.key);
      if (chunks === "complete") {
        expect(puts).toEqual([]);
        expect(standin.current(BUCKET, plain)).toBeUndefined();
        expect(run.text).not.toContain("sent again");
      } else {
        expect(puts).toEqual([plain]);
        expect(standin.current(BUCKET, plain)?.data.length).toBe(3000);
        expect(run.text).toContain("1 file recorded at the remote but not there was sent again");
      }
      expect(await recordedAtRemote(dir)).toEqual([A, B]);
    }, 240_000);
  }
});
