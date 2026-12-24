/**
 * An upload or a push says the data is at the remote only after a listing of the dataset's own
 * prefix showed every annexed key there at the size its key declares (#1934), and it repairs what
 * the listing disproves.
 *
 * git-annex's presence check is one HEAD per key and accepts any 200, so an object shorter or
 * longer than its key passes `git annex copy` and `git annex fsck --fast --from` alike. These
 * tests replace or delete a stored object behind git-annex and require the next run to withdraw
 * its location-log record and send the file again with `--fast` (one PUT, no HEAD), once: a file
 * sent again that is still wrong fails the run, named with both sizes, unstamped. A listing that
 * cannot be read in full is "could not verify", never a verdict, and writes nothing to the log.
 *
 * Upload steps 9 to 11 run in this process (`runDataSteps`, the production remote pointed at the
 * local S3 stand-in through `testEndpoint`); `nemar dataset push` runs as the real CLI entry
 * point in a child whose environment is built from nothing. The backend is a local Bun.serve
 * stand-in, GitHub's `nemarDatasets` URLs are rewritten to local bare repositories, and the ids
 * name nothing real.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { listedPlaceProblem, remoteLogFields } from "../src/lib/git-annex/remote-verify";
import {
  type UploadProgress,
  isStepCompleted,
  readUploadProgress,
  retainTrackingAfterSuccess,
  writeUploadProgress,
} from "../src/lib/upload-progress";
import { runDataSteps } from "../src/lib/upload/data-steps";
import type { UploadFileEntry } from "../src/lib/upload/transfer";
import type { DatasetInfo } from "../src/lib/upload/types";
import { makeScratch } from "./helpers/annex-repo";
import { type IsolatedCli, type RecordedRequest, startIsolatedCli } from "./helpers/isolated-cli";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const VERSION = new TextDecoder()
  .decode(Bun.spawnSync(["git", "annex", "version", "--raw"]).stdout)
  .trim();
console.log(`[upload-size-check] git-annex ${VERSION}`);

const REGION = "us-east-2";
const BUCKET = "nemar-dev";
const DUMMY_AWS = {
  AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000003",
  AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForSizeCheck",
};

/** Datasets whose upload-credentials request the backend stand-in answers 500. */
const NO_UPLOAD_CREDENTIALS = new Set<string>();

const scratch = makeScratch("upload-size-check");
let standin: S3Standin;
let cli: IsolatedCli;
let env: Record<string, string>;

function apiAnswer(req: RecordedRequest): Response {
  const match = /^\/datasets\/(nm\d{6})(\/.*)?$/.exec(req.path);
  const id = match?.[1];
  if (!id) return Response.json({ error: "not stood in" }, { status: 404 });
  const rest = match?.[2] ?? "";
  if (req.method === "GET" && rest === "") {
    return Response.json({
      dataset: {
        dataset_id: id,
        name: "A size-check dataset",
        github_repo: `nemarDatasets/${id}`,
        visibility: "private",
        status: "active",
      },
    });
  }
  const kind = req.method === "POST" ? /^\/(upload|download)-credentials$/.exec(rest)?.[1] : null;
  if (kind) {
    // A backend that cannot issue upload credentials: the push falls back to the environment's, once
    // the download credentials' answer has named the place.
    if (kind === "upload" && NO_UPLOAD_CREDENTIALS.has(id))
      return Response.json({ error: "down" }, { status: 500 });
    return Response.json({
      credentials: {
        access_key_id: DUMMY_AWS.AWS_ACCESS_KEY_ID,
        secret_access_key: DUMMY_AWS.AWS_SECRET_ACCESS_KEY,
        session_token: "dummy-session-token",
        expiration: new Date(Date.now() + 2 * 3600_000).toISOString(),
      },
      s3: { bucket: BUCKET, region: REGION, prefix: `${id}/objects` },
      ...(kind === "download" ? { storage_location: "public" } : {}),
      // Said only to a caller that asks whether it may upload, as the backend does.
      ...(kind === "download" && req.body?.for_upload === true ? { accepts_uploads: true } : {}),
    });
  }
  return Response.json({ error: "not stood in" }, { status: 404 });
}

async function sh(
  cwd: string,
  args: string[],
  extra: Record<string, string> = {},
): Promise<string> {
  const p = spawn(args, { cwd, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** The real CLI, in `cwd`. */
async function nemar(cwd: string, args: string[], extra: Record<string, string> = {}) {
  const p = spawn(["bun", "run", cli.entry, ...args], {
    cwd,
    env: cli.env({ ...env, ...extra }) as Record<string, string>,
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
    `${JSON.stringify({ Name: "A size-check dataset", BIDSVersion: "1.9.0" })}\n`,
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

/** The first upload of `files`, which must complete; then the state a finished upload leaves. */
async function uploaded(id: string, files: Record<string, number>) {
  const { dir, bare } = await newDataset(id);
  const dataFiles = writeData(dir, files);
  const first = await upload(dir, id, dataFiles, dataFiles, null);
  expect(first.status, first.text).toBe("ok");
  return { dir, bare, dataFiles, first };
}

const objectKey = async (dir: string, id: string, path: string): Promise<string> =>
  `${id}/objects/${await sh(dir, ["git", "annex", "lookupkey", path])}`;

/** Whole-prefix listings of the dataset's objects the stand-in was asked for. */
const inventoryCalls = (id: string) =>
  standin.calls("ListObjectsV2").filter((c) => c.key === `${id}/objects/`);

const stamped = (dir: string): boolean => {
  const progress = readUploadProgress(dir);
  return progress !== null && isStepCompleted(progress, "s3_upload");
};

const OBJECT_OPS = [
  "HeadObject",
  "PutObject",
  "CreateMultipartUpload",
  "UploadPart",
  "CompleteMultipartUpload",
] as const;

/**
 * What the stand-in was asked about one object, and how often the dataset's prefix was listed:
 * every HEAD, and the PUTs and multipart steps that were answered with success.
 */
function requestCounts(id: string, key: string): Record<string, number> {
  const counts: Record<string, number> = { ListObjectsV2: inventoryCalls(id).length };
  for (const op of OBJECT_OPS) {
    // A HEAD of any answer counts: one answered 404 is still the presence check `--fast` skips.
    // The others count only when they took effect, so a refused PUT is not a sent object.
    counts[op] = standin
      .calls(op)
      .filter((c) => c.key === key && (op === "HeadObject" || c.status < 300)).length;
  }
  return counts;
}

/** The requests of one run: `after` less `before`, printed so the report can quote it. */
function requestsOfRun(
  label: string,
  before: Record<string, number>,
  after: Record<string, number>,
): Record<string, number> {
  const run = Object.fromEntries(
    Object.keys(after).map((op) => [op, (after[op] ?? 0) - (before[op] ?? 0)]),
  );
  console.log(`[upload-size-check] ${label}: ${JSON.stringify(run)}`);
  return run;
}

/** The location log's answer for the remote, every annexed file whatever its local content. */
const recordedAtRemote = (dir: string) =>
  sh(dir, ["git", "annex", "find", "--include", "*", "--in", "nemar-s3"]);

const deleteObject = async (key: string) => {
  const gone = await fetch(`${standin.url}/${BUCKET}/${key}`, { method: "DELETE" });
  expect(gone.status).toBeLessThan(300);
  expect(standin.current(BUCKET, key)).toBeUndefined();
};

/** Objects put under the dataset's prefix, the remote's `annex-uuid` marker left out. */
const dataPuts = (id: string) =>
  standin
    .calls("PutObject")
    .filter((c) => c.key.startsWith(`${id}/objects/`) && !c.key.endsWith("/annex-uuid")).length;

/** Run `body` with `NEMAR_TEST_S3_ENDPOINT` set to `endpoint` (or unset), then restore it. */
async function withTestEndpoint<T>(endpoint: string | null, body: () => Promise<T>): Promise<T> {
  const saved = process.env.NEMAR_TEST_S3_ENDPOINT;
  if (endpoint === null) Reflect.deleteProperty(process.env, "NEMAR_TEST_S3_ENDPOINT");
  else process.env.NEMAR_TEST_S3_ENDPOINT = endpoint;
  try {
    return await body();
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "NEMAR_TEST_S3_ENDPOINT");
    else process.env.NEMAR_TEST_S3_ENDPOINT = saved;
  }
}

/**
 * A `git-annex` in front of the real one, first on PATH while a fault is armed. A
 * `setpresentkey` arms it; after that the Nth `git annex find` of the named kind fails ("remote
 * N": `--not --in nemar-s3`, "here N": `--in here`): a location-log read that fails right after
 * the reconcile's writes. Transparent when no fault is named.
 */
const FAULT = { dir: "", state: "" };
function faultyAnnex(): void {
  if (FAULT.dir) return;
  FAULT.dir = join(scratch.root, "faulty-annex-bin");
  FAULT.state = join(scratch.root, "faulty-annex-state");
  mkdirSync(FAULT.dir, { recursive: true });
  mkdirSync(FAULT.state, { recursive: true });
  const real = Bun.which("git-annex");
  if (!real) throw new Error("git-annex is not on PATH");
  writeFileSync(
    join(FAULT.dir, "git-annex"),
    `#!/bin/sh
real='${real}'
state='${FAULT.state}'
if [ "$1" = "setpresentkey" ]; then
  "$real" "$@"; code=$?
  [ -f "$state/spec" ] && touch "$state/armed"
  exit $code
fi
if [ "$1" = "find" ] && [ -f "$state/armed" ]; then
  read kind n < "$state/spec"
  match=0
  case " $* " in *" --not --in nemar-s3 "*) [ "$kind" = remote ] && match=1 ;; esac
  case " $* " in *" --in here "*) [ "$kind" = here ] && match=1 ;; esac
  if [ "$match" = 1 ]; then
    c=$(cat "$state/count" 2>/dev/null || echo 0); c=$((c + 1)); echo "$c" > "$state/count"
    if [ "$c" = "$n" ]; then echo "git-annex: injected read failure (test)" >&2; exit 1; fi
  fi
fi
exec "$real" "$@"
`,
  );
  chmodSync(join(FAULT.dir, "git-annex"), 0o755);
}

/** Run `body` with the faulty git-annex first on PATH and `spec` armed, then disarm it. */
async function withFault<T>(spec: string, body: () => Promise<T>): Promise<T> {
  faultyAnnex();
  for (const f of ["spec", "armed", "count"]) rmSync(join(FAULT.state, f), { force: true });
  writeFileSync(join(FAULT.state, "spec"), `${spec}\n`);
  const path = env.PATH;
  env.PATH = `${FAULT.dir}:${path}`;
  try {
    return await body();
  } finally {
    env.PATH = path;
    for (const f of ["spec", "armed", "count"]) rmSync(join(FAULT.state, f), { force: true });
  }
}

/**
 * An uploaded dataset with two records to withdraw: a (short object, content here) and b (no
 * object, no content here); c stays whole, so not every record is withdrawn.
 */
async function withdrawable(id: string) {
  const made = await uploaded(id, {
    "sub-01/eeg/a.edf": 4096,
    "sub-01/eeg/b.edf": 3000,
    "sub-01/eeg/c.edf": 2048,
  });
  standin.putObject(
    BUCKET,
    await objectKey(made.dir, id, "sub-01/eeg/a.edf"),
    new Uint8Array(1000),
  );
  await deleteObject(await objectKey(made.dir, id, "sub-01/eeg/b.edf"));
  await sh(made.dir, ["git", "annex", "drop", "--force", "--", "sub-01/eeg/b.edf"]);
  expect(retainTrackingAfterSuccess(made.dir)).toBe(true);
  return made;
}

/** The remote's uuid, as the location log names it. */
const remoteUuid = (dir: string) => sh(dir, ["git", "config", "remote.nemar-s3.annex-uuid"]);
const sizeStampOf = (dir: string) => readUploadProgress(dir)?.size_checked_at;

describe(`upload steps 9 to 11 check sizes at the remote, on git-annex ${VERSION}`, () => {
  test("the environment reaches no real host", () => {
    expect(env[API_URL_OVERRIDE_ENV]).toStartWith("http://localhost:");
    expect(standin.url).toStartWith("http://127.0.0.1:");
  });

  test("a clean upload completes, stamps, and lists the dataset's prefix before and after the copy", async () => {
    const id = "nm099940";
    const { dir, first } = await uploaded(id, {
      "sub-01/eeg/a.edf": 4096,
      "sub-01/eeg/b.edf": 3000,
    });
    expect(stamped(dir)).toBe(true);
    expect(standin.current(BUCKET, await objectKey(dir, id, "sub-01/eeg/a.edf"))?.data.length).toBe(
      4096,
    );
    const calls = inventoryCalls(id);
    console.log(`[upload-size-check] clean run: ${calls.length} ListObjectsV2 request(s)`);
    expect(calls.length).toBe(2);
    expect(first.text).toMatch(/2 .*size-checked/);
    expect(first.text).not.toContain("sent again");
  }, 180_000);

  test("an object replaced by a shorter one is withdrawn and sent again by the next run: one PUT, no HEAD", async () => {
    const id = "nm099941";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096, "sub-01/eeg/b.edf": 3000 });
    const key = await objectKey(dir, id, path);
    standin.putObject(BUCKET, key, new Uint8Array(1000));
    // What a finished upload leaves behind: the tracking stamp alone.
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const before = requestCounts(id, key);
    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const run = requestsOfRun("shorter object replaced", before, requestCounts(id, key));
    expect(second.status, second.text).toBe("ok");
    // One listing to find it, one PUT to replace it with no HEAD before it, one listing to judge.
    expect(run).toEqual({
      ListObjectsV2: 2,
      HeadObject: 0,
      PutObject: 1,
      CreateMultipartUpload: 0,
      UploadPart: 0,
      CompleteMultipartUpload: 0,
    });
    expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
    expect(second.text).toContain(
      "1 data file recorded at the S3 remote was at another size in its listing: withdrawn from the location log, to be sent again",
    );
    expect(second.text).toContain("1 file at another size at the remote was sent again");
    expect(second.text).toMatch(/2 files size-checked/);
    expect(await recordedAtRemote(dir)).toContain(path);
    expect(stamped(dir)).toBe(true);
  }, 180_000);

  test("an object longer than its key declares is replaced the same way, beside a new file", async () => {
    const id = "nm099942";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096 });
    const key = await objectKey(dir, id, path);
    standin.putObject(BUCKET, key, new Uint8Array(5000));
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const added = writeData(dir, { "sub-02/eeg/c.edf": 2048 });
    const before = requestCounts(id, key);
    const second = await upload(dir, id, [...dataFiles, ...added], added, readUploadProgress(dir));
    const run = requestsOfRun("longer object replaced", before, requestCounts(id, key));
    expect(second.status, second.text).toBe("ok");
    expect(run.PutObject).toBe(1);
    expect(run.HeadObject).toBe(0);
    expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
    expect(second.text).toContain("1 file at another size at the remote was sent again");
    expect(readUploadProgress(dir)?.files["sub-02/eeg/c.edf"]?.status).toBe("uploaded");
    expect(stamped(dir)).toBe(true);
  }, 180_000);

  test("a zero-byte file whose key declares 0 passes; an emptied object under a sized key is replaced", async () => {
    const id = "nm099943";
    const { dir, dataFiles } = await uploaded(id, {
      "sub-01/eeg/empty.edf": 0,
      "sub-01/eeg/a.edf": 4096,
    });
    expect(await sh(dir, ["git", "annex", "lookupkey", "sub-01/eeg/empty.edf"])).toContain("-s0--");
    expect(stamped(dir)).toBe(true);
    const key = await objectKey(dir, id, "sub-01/eeg/a.edf");
    const emptyKey = await objectKey(dir, id, "sub-01/eeg/empty.edf");
    standin.putObject(BUCKET, key, new Uint8Array(0));
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const emptyPuts = requestCounts(id, emptyKey).PutObject;
    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    expect(second.status, second.text).toBe("ok");
    expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
    // The zero-byte object is at its declared size and is not sent again.
    expect(requestCounts(id, emptyKey).PutObject).toBe(emptyPuts);
    expect(second.text).toContain("1 file at another size at the remote was sent again");
  }, 180_000);

  for (const fault of [
    { status: 403, code: "AccessDenied" },
    { status: 500, code: "InternalError" },
  ]) {
    test(`a listing that answers ${fault.status} ends in "could not verify", before anything is sent or recorded`, async () => {
      const id = `nm09995${fault.status === 403 ? 0 : 1}`;
      const { dir } = await newDataset(id);
      const dataFiles = writeData(dir, { "sub-01/eeg/a.edf": 4096 });
      standin.inject("ListObjectsV2", { ...fault, key: `${id}/objects/` });
      const refusedBefore = standin
        .calls("ListObjectsV2")
        .filter((c) => c.status === fault.status).length;
      const putsBefore = dataPuts(id);
      try {
        const run = await upload(dir, id, dataFiles, dataFiles, null);
        expect(run.status, run.text).toBe("fail");
        expect(run.text).toMatch(/could not verify/i);
        expect(run.text).toContain(String(fault.status));
        // Not a verdict about the data: no file is called missing or wrong.
        expect(run.text).not.toMatch(/another size|not at the remote|not there/i);
        // A 403 says the same thing however often it is asked; a 500 can pass, so it is tried
        // three times before the listing is given up.
        const refused = standin.calls("ListObjectsV2").filter((c) => c.status === fault.status);
        expect(refused.length - refusedBefore).toBe(fault.status === 403 ? 1 : 3);
        expect(run.text).toContain("Nothing was marked uploaded. Nothing was retracted");
        expect(stamped(dir)).toBe(false);
        expect(readUploadProgress(dir)?.files["sub-01/eeg/a.edf"]?.status).not.toBe("uploaded");
        // The listing comes before the copy, so nothing was sent and nothing recorded.
        expect(dataPuts(id)).toBe(putsBefore);
        expect(await recordedAtRemote(dir)).toBe("");
      } finally {
        standin.clearFaults();
      }
    }, 180_000);
  }

  test("a wrong-size key with no content here is withdrawn, ends incomplete, and is no longer recorded", async () => {
    const id = "nm099949";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096, "sub-01/eeg/b.edf": 3000 });
    const key = await objectKey(dir, id, path);
    await sh(dir, ["git", "annex", "drop", "--force", "--", path]);
    expect(await sh(dir, ["git", "annex", "find", "--not", "--in", "here"])).toBe(path);
    standin.putObject(BUCKET, key, new Uint8Array(1000));
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const before = requestCounts(id, key);
    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const run = requestsOfRun("wrong size, no content here", before, requestCounts(id, key));
    expect(second.status, second.text).toBe("fail");
    expect(second.text).toContain("S3 upload incomplete: 1 of 2 annexed data files");
    expect(second.text).toContain("1 file withdrawn from the location log was not sent.");
    expect(second.text).toContain("no content in this repository");
    expect(second.text).toContain(`git annex get -- '${path}'`);
    // The withdrawal stays: the log no longer claims the short object.
    expect(await recordedAtRemote(dir)).toBe("sub-01/eeg/b.edf");
    expect(run.PutObject).toBe(0);
    expect(standin.current(BUCKET, key)?.data.length).toBe(1000);
    expect(stamped(dir)).toBe(false);
  }, 180_000);

  test("an earlier run that left a short object unrecorded: the object is replaced, with no HEAD", async () => {
    // What an interrupted run can leave: the location log does not record the key, and a short
    // object sits under its name. Without `--fast` git-annex's HEAD finds it and records it.
    const id = "nm099952";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096 });
    const key = await sh(dir, ["git", "annex", "lookupkey", path]);
    await sh(dir, ["git", "annex", "setpresentkey", key, await remoteUuid(dir), "0"]);
    expect(await sh(dir, ["git", "annex", "find", "--not", "--in", "nemar-s3"])).toBe(path);
    standin.putObject(BUCKET, `${id}/objects/${key}`, new Uint8Array(1000));
    const before = requestCounts(id, `${id}/objects/${key}`);

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const run = requestsOfRun(
      "short object, unrecorded",
      before,
      requestCounts(id, `${id}/objects/${key}`),
    );
    expect(second.status, second.text).toBe("ok");
    expect(run).toMatchObject({ ListObjectsV2: 2, HeadObject: 0, PutObject: 1 });
    expect(standin.current(BUCKET, `${id}/objects/${key}`)?.data.length).toBe(4096);
    expect(await recordedAtRemote(dir)).toBe(path);
    expect(stamped(dir)).toBe(true);
  }, 240_000);

  test("withdrawn files are told apart by what became of them, whatever the run ends in", async () => {
    // a: a short object, content here (withdrawn, sent again). b: not at the remote, no content
    // here (withdrawn, not sent). c: whole at the remote, no content here, judged by the listing
    // alone (no HEAD and no PUT). The run ends incomplete, for b. Neither file is said to be
    // sent that was not, and b gets the command that fetches it. a2 holds a's content under
    // another name: one key, sent once, so both are "sent again" and neither "not sent".
    const id = "nm099970";
    const a = "sub-01/eeg/a.edf";
    const a2 = "sub-02/eeg/a.edf";
    const b = "sub-01/eeg/b.edf";
    const c = "sub-01/eeg/c.edf";
    const { dir, dataFiles } = await uploaded(id, { [a]: 4096, [b]: 3000, [c]: 2048 });
    mkdirSync(join(dir, "sub-02/eeg"), { recursive: true });
    writeFileSync(join(dir, a2), readFileSync(join(dir, a)));
    await sh(dir, ["git", "annex", "add", "--", a2]);
    await sh(dir, ["git", "commit", "-q", "-m", "a second name for a"]);
    expect(await sh(dir, ["git", "annex", "lookupkey", a2])).toBe(
      await sh(dir, ["git", "annex", "lookupkey", a]),
    );
    const keyA = await objectKey(dir, id, a);
    const keyB = await objectKey(dir, id, b);
    const keyC = await objectKey(dir, id, c);
    standin.putObject(BUCKET, keyA, new Uint8Array(1000));
    await deleteObject(keyB);
    await sh(dir, ["git", "annex", "drop", "--force", "--", b, c]);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    try {
      const before = requestCounts(id, keyA);
      const beforeC = requestCounts(id, keyC);
      const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
      const run = requestsOfRun("three files, a", before, requestCounts(id, keyA));
      expect(second.status, second.text).toBe("fail");
      expect(second.text).toContain("S3 upload incomplete: 1 of 4 annexed data files");
      expect(second.text).toContain(
        "  2 data files recorded at the S3 remote were at another size or not there in its listing: withdrawn from the location log, to be sent again",
      );
      expect(second.text).toContain(
        "  1 data file recorded at the S3 remote was at another size or not there in its listing: withdrawn from the location log, and not sent, because its content is not in this repository",
      );
      expect(second.text).toContain(
        "2 files recorded at the remote at another size or not there were withdrawn from the location log and sent again in this run.",
      );
      expect(second.text).not.toContain("not sent before the run stopped");
      expect(second.text).toContain("1 file withdrawn from the location log was not sent.");
      expect(second.text).toContain(`\`git annex get -- '${b}'\`, then re-run.`);
      expect(second.text).not.toContain("Nothing was retracted");
      expect(run).toMatchObject({ HeadObject: 0, PutObject: 1 });
      expect(requestCounts(id, keyC)).toMatchObject({
        HeadObject: beforeC.HeadObject,
        PutObject: beforeC.PutObject,
      });
      expect(standin.current(BUCKET, keyA)?.data.length).toBe(4096);
      // b stays withdrawn; a was sent again and recorded; c was never touched.
      expect((await recordedAtRemote(dir)).split("\n").sort()).toEqual([a, c, a2].sort());
    } finally {
      standin.clearFaults();
    }
  }, 180_000);

  test("writes the log cannot read back are said as such, with the fetch command, in an upload", async () => {
    const id = "nm099972";
    const { dir, dataFiles } = await withdrawable(id);
    const second = await withFault("remote 1", () =>
      upload(dir, id, dataFiles, [], readUploadProgress(dir)),
    );
    expect(second.status, second.text).toBe("fail");
    expect(second.text).toContain(
      "the location log could not be read after it was reconciled with the listing",
    );
    expect(second.text).toContain(
      "This run wrote 2 withdrawals to the location log and could not read them back, so whether they took is not known; re-running reads the log again.",
    );
    expect(second.text).toContain(
      "Of the files whose record may have been withdrawn, 1 has no content in this repository: fetch it with `git annex get -- 'sub-01/eeg/b.edf'`, then re-run.",
    );
    expect(second.text).not.toContain("Nothing was retracted");
  }, 180_000);

  test("a run that recorded files from the listing and then could not verify says so", async () => {
    const id = "nm099971";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096 });
    const key = await sh(dir, ["git", "annex", "lookupkey", path]);
    await sh(dir, ["git", "annex", "setpresentkey", key, await remoteUuid(dir), "0"]);
    const added = writeData(dir, { "sub-02/eeg/c.edf": 2048 });
    // The first listing is read; the one after the copy is refused.
    standin.inject("ListObjectsV2", {
      status: 403,
      code: "AccessDenied",
      key: `${id}/objects/`,
      after: 1,
    });
    try {
      const second = await upload(
        dir,
        id,
        [...dataFiles, ...added],
        added,
        readUploadProgress(dir),
      );
      expect(second.status, second.text).toBe("fail");
      expect(second.text).toMatch(/could not verify/i);
      expect(second.text).toContain(
        "1 file that the listing showed at its declared size was recorded at the remote without sending. Otherwise the location log records what git-annex recorded, including any file this run copied.",
      );
      expect(second.text).not.toContain("Nothing was retracted");
    } finally {
      standin.clearFaults();
    }
  }, 180_000);

  test("an earlier run that left a whole object unrecorded: it is recorded, with no PUT at all", async () => {
    const id = "nm099960";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096, "sub-01/eeg/b.edf": 3000 });
    const key = await sh(dir, ["git", "annex", "lookupkey", path]);
    await sh(dir, ["git", "annex", "setpresentkey", key, await remoteUuid(dir), "0"]);
    expect(await sh(dir, ["git", "annex", "find", "--not", "--in", "nemar-s3"])).toBe(path);
    const putsBefore = dataPuts(id);
    const listedBefore = inventoryCalls(id).length;

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    expect(second.status, second.text).toBe("ok");
    expect(dataPuts(id)).toBe(putsBefore);
    // Nothing was sent, so the one listing that found it is also the verdict.
    expect(inventoryCalls(id).length - listedBefore).toBe(1);
    expect(second.text).toContain(
      "1 file already at the remote at the declared size was recorded without sending",
    );
    expect((await recordedAtRemote(dir)).split("\n").sort()).toEqual([path, "sub-01/eeg/b.edf"]);
    expect(stamped(dir)).toBe(true);
  }, 180_000);

  test("an object deleted behind git-annex is sent again in the same run", async () => {
    const id = "nm099953";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096, "sub-01/eeg/b.edf": 3000 });
    const key = await objectKey(dir, id, path);
    await deleteObject(key);
    // The size-check stamp is for another set, so the remote is listed, and the listing finds
    // the hole.
    const progress = readUploadProgress(dir) as UploadProgress;
    progress.size_checked_fingerprint = "another-set";
    expect(writeUploadProgress(dir, progress)).toBe(true);
    const before = requestCounts(id, key);

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const run = requestsOfRun("deleted object", before, requestCounts(id, key));
    expect(second.status, second.text).toBe("ok");
    expect(run).toMatchObject({ HeadObject: 0, PutObject: 1 });
    expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
    expect(second.text).toContain("1 file recorded at the remote but not there was sent again");
    expect(stamped(dir)).toBe(true);
  }, 240_000);

  test("the size-check stamp is off the disk before the first byte of a run is sent", async () => {
    // A run killed after sending must not leave a stamp that predates what it sent.
    const id = "nm099954";
    const { dir, dataFiles } = await uploaded(id, { "sub-01/eeg/a.edf": 4096 });
    expect(typeof sizeStampOf(dir)).toBe("string");
    const added = writeData(dir, { "sub-02/eeg/c.edf": 2048 });
    let atFirstPut: unknown = "no object was put";
    standin.beforeOp(
      "PutObject",
      () => {
        atFirstPut = sizeStampOf(dir);
      },
      standin.opCount("PutObject") + 1,
    );
    const second = await upload(dir, id, [...dataFiles, ...added], added, readUploadProgress(dir));
    expect(second.status, second.text).toBe("ok");
    expect(atFirstPut).toBeUndefined();
    // And the run that listed after its last byte stamps again.
    expect(typeof sizeStampOf(dir)).toBe("string");
  }, 180_000);

  test("a listing that would withdraw every one of two or more records, one without content here, withdraws nothing", async () => {
    // A complete, empty listing of a dataset with recorded files is also what a listing of the
    // wrong place (another bucket, environment or prefix) looks like. With a file whose content
    // is not here, this run could not send back what it withdrew, so it writes nothing.
    const id = "nm099955";
    const a = "sub-01/eeg/a.edf";
    const b = "sub-01/eeg/b.edf";
    const { dir, dataFiles } = await uploaded(id, { [a]: 4096, [b]: 3000 });
    await deleteObject(await objectKey(dir, id, a));
    await deleteObject(await objectKey(dir, id, b));
    await sh(dir, ["git", "annex", "drop", "--force", "--", b]);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const putsBefore = dataPuts(id);

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    expect(second.status, second.text).toBe("fail");
    expect(second.text).toMatch(/could not verify/i);
    expect(second.text).toContain(
      "the listing of the remote shows none of the 2 files the location log records there, and 1 of them has no content in this repository to send again; no record is withdrawn on the word of one such listing, so this run changed nothing",
    );
    expect(second.text).toContain("Nothing was retracted");
    expect((await recordedAtRemote(dir)).split("\n").sort()).toEqual([a, b]);
    expect(dataPuts(id)).toBe(putsBefore);
    expect(stamped(dir)).toBe(false);
  }, 180_000);

  test("a prefix that lost every object, all content here, is sent everything again: PUTs, no HEAD", async () => {
    const id = "nm099963";
    const a = "sub-01/eeg/a.edf";
    const b = "sub-01/eeg/b.edf";
    const { dir, dataFiles } = await uploaded(id, { [a]: 4096, [b]: 3000 });
    const keyA = await objectKey(dir, id, a);
    const keyB = await objectKey(dir, id, b);
    await deleteObject(keyA);
    await deleteObject(keyB);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const beforeA = requestCounts(id, keyA);
    const beforeB = requestCounts(id, keyB);

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const runA = requestsOfRun("every object lost, a", beforeA, requestCounts(id, keyA));
    const runB = requestsOfRun("every object lost, b", beforeB, requestCounts(id, keyB));
    expect(second.status, second.text).toBe("ok");
    for (const run of [runA, runB]) {
      expect(run).toMatchObject({ ListObjectsV2: 2, HeadObject: 0, PutObject: 1 });
    }
    expect(standin.current(BUCKET, keyA)?.data.length).toBe(4096);
    expect(standin.current(BUCKET, keyB)?.data.length).toBe(3000);
    expect(second.text).toContain("2 files recorded at the remote but not there were sent again");
    expect((await recordedAtRemote(dir)).split("\n").sort()).toEqual([a, b]);
    expect(stamped(dir)).toBe(true);
  }, 180_000);

  test("every recorded object at another size, all content here, is replaced", async () => {
    const id = "nm099964";
    const a = "sub-01/eeg/a.edf";
    const b = "sub-01/eeg/b.edf";
    const { dir, dataFiles } = await uploaded(id, { [a]: 4096, [b]: 3000 });
    const keyA = await objectKey(dir, id, a);
    const keyB = await objectKey(dir, id, b);
    standin.putObject(BUCKET, keyA, new Uint8Array(1000));
    standin.putObject(BUCKET, keyB, new Uint8Array(5000));
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const beforeA = requestCounts(id, keyA);
    const beforeB = requestCounts(id, keyB);

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const runA = requestsOfRun("every object wrong, a", beforeA, requestCounts(id, keyA));
    const runB = requestsOfRun("every object wrong, b", beforeB, requestCounts(id, keyB));
    expect(second.status, second.text).toBe("ok");
    for (const run of [runA, runB]) {
      expect(run).toMatchObject({ ListObjectsV2: 2, HeadObject: 0, PutObject: 1 });
    }
    expect(standin.current(BUCKET, keyA)?.data.length).toBe(4096);
    expect(standin.current(BUCKET, keyB)?.data.length).toBe(3000);
    expect(second.text).toContain("2 files at another size at the remote were sent again");
    expect(stamped(dir)).toBe(true);
  }, 180_000);

  test("some objects missing, one without content here: both withdrawn, one sent, the run incomplete", async () => {
    const id = "nm099965";
    const a = "sub-01/eeg/a.edf";
    const b = "sub-01/eeg/b.edf";
    const c = "sub-01/eeg/c.edf";
    const { dir, dataFiles } = await uploaded(id, { [a]: 4096, [b]: 3000, [c]: 2048 });
    const keyA = await objectKey(dir, id, a);
    const keyB = await objectKey(dir, id, b);
    await deleteObject(keyA);
    await deleteObject(keyB);
    await sh(dir, ["git", "annex", "drop", "--force", "--", b]);
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const beforeA = requestCounts(id, keyA);
    const beforeB = requestCounts(id, keyB);

    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    const runA = requestsOfRun("mixed, a (content here)", beforeA, requestCounts(id, keyA));
    const runB = requestsOfRun("mixed, b (no content here)", beforeB, requestCounts(id, keyB));
    expect(second.status, second.text).toBe("fail");
    expect(second.text).toContain("S3 upload incomplete: 1 of 3 annexed data files");
    expect(second.text).toContain("1 file withdrawn from the location log was not sent.");
    expect(runA).toMatchObject({ HeadObject: 0, PutObject: 1 });
    expect(runB.PutObject).toBe(0);
    expect(standin.current(BUCKET, keyA)?.data.length).toBe(4096);
    // b's withdrawal stays; a was sent again and recorded.
    expect((await recordedAtRemote(dir)).split("\n").sort()).toEqual([a, c]);
    expect(stamped(dir)).toBe(false);
  }, 180_000);

  test("a run that could not verify changes nothing in the log, leaves no size-check stamp, and says so", async () => {
    const id = "nm099956";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096 });
    // Nothing pending and the recorded check fresh; the size-check stamp is for another set, so
    // the remote is listed, and the listing is refused.
    const progress = readUploadProgress(dir) as UploadProgress;
    progress.size_checked_fingerprint = "another-set";
    expect(writeUploadProgress(dir, progress)).toBe(true);
    expect(typeof sizeStampOf(dir)).toBe("string");
    const putsBefore = dataPuts(id);
    standin.inject("ListObjectsV2", { status: 403, code: "AccessDenied", key: `${id}/objects/` });
    try {
      const run = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
      expect(run.status, run.text).toBe("fail");
      expect(run.text).toMatch(/could not verify/i);
      expect(run.text).toContain(
        "Nothing was retracted: the location log records what git-annex recorded, including any file this run copied.",
      );
      expect(run.text).not.toContain("withdrew");
      // An unread listing never withdraws and never sends.
      expect(await recordedAtRemote(dir)).toBe(path);
      expect(dataPuts(id)).toBe(putsBefore);
      expect(sizeStampOf(dir)).toBeUndefined();
      expect(stamped(dir)).toBe(false);
    } finally {
      standin.clearFaults();
    }
  }, 180_000);

  test("credentials that expired before the listing are renewed once and the listing asked again", async () => {
    const id = "nm099957";
    const { dir } = await newDataset(id);
    const dataFiles = writeData(dir, { "sub-01/eeg/a.edf": 4096 });
    const credentialRequests = () =>
      cli.requests.filter((r) => r.path === `/datasets/${id}/upload-credentials`).length;
    standin.inject("ListObjectsV2", {
      status: 400,
      code: "ExpiredToken",
      key: `${id}/objects/`,
      times: 1,
    });
    try {
      const run = await upload(dir, id, dataFiles, dataFiles, null);
      expect(run.status, run.text).toBe("ok");
      expect(run.text).toContain("Renewed upload credentials (expired before the size check");
      // One request to open the remote, one to renew.
      expect(credentialRequests()).toBe(2);
      expect(run.text).toMatch(/1 file size-checked/);
      expect(stamped(dir)).toBe(true);
    } finally {
      standin.clearFaults();
    }
  }, 180_000);

  test("credentials still refused as expired after the one renewal: could not verify", async () => {
    const id = "nm099958";
    const { dir } = await newDataset(id);
    const dataFiles = writeData(dir, { "sub-01/eeg/a.edf": 4096 });
    standin.inject("ListObjectsV2", { status: 400, code: "ExpiredToken", key: `${id}/objects/` });
    const refusedBefore = standin.calls("ListObjectsV2").filter((c) => c.status === 400).length;
    try {
      const run = await upload(dir, id, dataFiles, dataFiles, null);
      expect(run.status, run.text).toBe("fail");
      expect(run.text).toMatch(/could not verify/i);
      expect(run.text).toContain("ExpiredToken");
      expect(
        standin.calls("ListObjectsV2").filter((c) => c.status === 400).length - refusedBefore,
      ).toBe(2);
      expect(stamped(dir)).toBe(false);
    } finally {
      standin.clearFaults();
    }
  }, 180_000);

  test("credentials that expire during the resend are renewed and the resend goes on", async () => {
    const id = "nm099961";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096, "sub-01/eeg/b.edf": 3000 });
    const key = await objectKey(dir, id, path);
    standin.putObject(BUCKET, key, new Uint8Array(1000));
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    // Twice: git-annex retries a failed transfer once on its own, so one refusal never reaches
    // the CLI (measured on 10.20261113).
    standin.inject("PutObject", { status: 400, code: "ExpiredToken", key, times: 2 });
    const before = requestCounts(id, key);
    try {
      const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
      const run = requestsOfRun("resend after expiry", before, requestCounts(id, key));
      expect(second.status, second.text).toBe("ok");
      expect(second.text).toContain("Renewed upload credentials (expired during copy");
      expect(run).toMatchObject({ HeadObject: 0, PutObject: 1 });
      expect(
        standin.calls("PutObject").filter((c) => c.key === key && c.status === 400),
      ).toHaveLength(2);
      expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
      expect(stamped(dir)).toBe(true);
    } finally {
      standin.clearFaults();
    }
  }, 180_000);

  test("a file sent again that is still at another size fails the run once, named whole on one line", async () => {
    // The stand-in shortens the object again before every listing, so the one send this run
    // allows cannot repair it. RUNAWAY bounds the shortening: a run that sent the file again
    // and again would, after that many listings, find it whole, end `ok`, and fail this test
    // instead of running forever.
    const id = "nm099959";
    const odd = "sub-01/eeg/odd +&%é\nname.edf";
    const { dir, dataFiles, first } = await uploaded(id, { [odd]: 4096, "sub-01/eeg/b.edf": 3000 });
    expect(first.text).toMatch(/2 files size-checked/);
    // `git annex lookupkey` does not take a name with a newline, so the object is found by
    // its size: the name's non-ASCII letter makes the file 4097 bytes, and its key says so.
    const oddKeys = standin.keys(BUCKET, `${id}/objects/`).filter((k) => k.includes("-s4097--"));
    expect(oddKeys).toHaveLength(1);
    const oddKey = oddKeys[0] as string;
    const RUNAWAY = 6;
    let active = true;
    const firstListing = standin.opCount("ListObjectsV2") + 1;
    for (let n = firstListing; n < firstListing + RUNAWAY; n++) {
      standin.beforeOp(
        "ListObjectsV2",
        () => {
          if (active) standin.putObject(BUCKET, oddKey, new Uint8Array(10));
        },
        n,
      );
    }
    expect(retainTrackingAfterSuccess(dir)).toBe(true);
    const before = requestCounts(id, oddKey);
    let second: Awaited<ReturnType<typeof upload>>;
    try {
      second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    } finally {
      active = false;
    }
    const run = requestsOfRun("still wrong after the resend", before, requestCounts(id, oddKey));
    expect(run.PutObject).toBe(1);
    expect(run.ListObjectsV2).toBe(2);
    expect(second.status, second.text).toBe("fail");
    expect(second.text).toMatch(/1 of 2 /);
    expect(second.text).toContain("(1 at another size)");
    expect(second.text).toContain("though this run sent it (1 at another size)");
    expect(second.text).not.toContain("sent it again");
    const named = second.text.split("\n").filter((line) => line.includes("bytes at the remote"));
    expect(named).toHaveLength(1);
    // The newline is written out as two characters, so the message stays one line.
    expect(named[0]).toContain(
      "sub-01/eeg/odd +&%é\\nname.edf: 10 bytes at the remote, 4097 bytes declared",
    );
    expect(second.text).toContain(
      `This file was sent in this run, and the listing taken afterwards still does not show it at the size its annex key declares. Each run sends a file at most once: re-running lists the remote again, withdraws the record of a file not there at its size and sends it once more. If it fails the size check again, write to support@nemar.org with the dataset id (${id}) and the file name above.`,
    );
    expect(second.text).toContain("Nothing was marked uploaded.");
    expect(second.text).not.toContain("sub-01/eeg/b.edf:");
    expect(stamped(dir)).toBe(false);
  }, 240_000);

  test("a progress file stamped by an older CLI is checked again", async () => {
    const id = "nm099944";
    const path = "sub-01/eeg/a.edf";
    const { dir, dataFiles } = await uploaded(id, { [path]: 4096 });
    const key = await objectKey(dir, id, path);
    standin.putObject(BUCKET, key, new Uint8Array(1000));
    // The older CLI's file: `s3_upload` stamped, and no size-check stamp of any kind.
    const before = readUploadProgress(dir) as UploadProgress;
    const old: UploadProgress = {
      dataset_id: before.dataset_id,
      started_at: before.started_at,
      updated_at: before.updated_at,
      files: before.files,
      completed_steps: ["tracking", "s3_upload"],
    };
    expect(writeUploadProgress(dir, old)).toBe(true);
    const listedBefore = inventoryCalls(id).length;
    const second = await upload(dir, id, dataFiles, [], readUploadProgress(dir));
    expect(inventoryCalls(id).length).toBeGreaterThan(listedBefore);
    expect(second.status, second.text).toBe("ok");
    expect(second.text).not.toContain("S3 upload already completed (skipping)");
    expect(second.text).toContain("1 file at another size at the remote was sent again");
    expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
    expect(stamped(dir)).toBe(true);
  }, 180_000);
});

describe(`nemar dataset push checks sizes before it pushes git, on git-annex ${VERSION}`, () => {
  /** An uploaded dataset pushed to its bare repository, then one more annexed file committed. */
  async function pushable(
    id: string,
    files: Record<string, number> = { "sub-01/eeg/a.edf": 4096 },
  ) {
    const made = await uploaded(id, files);
    await sh(made.dir, ["git", "push", "-q", "origin", "main", "git-annex"]);
    writeData(made.dir, { "sub-02/eeg/c.edf": 2048 });
    await sh(made.dir, ["git", "annex", "add", "sub-02/eeg/c.edf"]);
    await sh(made.dir, ["git", "commit", "-q", "-m", "Add sub-02"]);
    return made;
  }
  const mainOf = (repo: string) => sh(repo, ["git", "rev-parse", "main"]);

  test("a clean push lists before and after the copy, checks sizes and pushes git", async () => {
    const id = "nm099945";
    const { dir, bare } = await pushable(id);
    const listedBefore = inventoryCalls(id).length;
    const r = await nemar(dir, ["dataset", "push"]);
    expect(r.code, r.log).toBe(0);
    expect(inventoryCalls(id).length).toBe(listedBefore + 2);
    expect(r.log).toMatch(/2 .*size-checked/);
    expect(await mainOf(bare)).toBe(await mainOf(dir));
  }, 240_000);

  test("a shorter object at the remote is sent again before git is pushed", async () => {
    const id = "nm099946";
    const path = "sub-01/eeg/a.edf";
    const { dir, bare } = await pushable(id);
    const key = await objectKey(dir, id, path);
    standin.putObject(BUCKET, key, new Uint8Array(1000));
    const before = requestCounts(id, key);
    const r = await nemar(dir, ["dataset", "push"]);
    const run = requestsOfRun("push, shorter object", before, requestCounts(id, key));
    expect(r.code, r.log).toBe(0);
    expect(run).toMatchObject({ ListObjectsV2: 2, HeadObject: 0, PutObject: 1 });
    expect(standin.current(BUCKET, key)?.data.length).toBe(4096);
    expect(r.log).toContain("1 file at another size at the remote was sent again");
    expect(await mainOf(bare)).toBe(await mainOf(dir));
  }, 240_000);

  test("a multipart-size object at another size is replaced by one multipart upload", async () => {
    // 13 MiB under a 6 MiB part size: three parts. A part size under about 5.1 MiB is refused by
    // S3's 5 MiB minimum, because git-annex builds parts from whole 32,752-byte reads.
    const id = "nm099962";
    const path = "sub-01/eeg/big.edf";
    const size = 13 * 1024 * 1024;
    const { dir, bare } = await pushable(id, { [path]: size });
    await sh(dir, ["git", "annex", "enableremote", "nemar-s3", "partsize=6MiB"], DUMMY_AWS);
    const key = await objectKey(dir, id, path);
    standin.putObject(BUCKET, key, new Uint8Array(32_752 * 3));
    const before = requestCounts(id, key);
    const r = await nemar(dir, ["dataset", "push"]);
    const run = requestsOfRun("push, multipart object", before, requestCounts(id, key));
    expect(r.code, r.log).toBe(0);
    expect(run).toEqual({
      ListObjectsV2: 2,
      HeadObject: 0,
      PutObject: 0,
      CreateMultipartUpload: 1,
      UploadPart: 3,
      CompleteMultipartUpload: 1,
    });
    expect(standin.current(BUCKET, key)?.data.length).toBe(size);
    expect(r.log).toContain("1 file at another size at the remote was sent again");
    expect(await mainOf(bare)).toBe(await mainOf(dir));
  }, 300_000);

  test("a listing that answers 403: exit 1, could not verify, nothing sent, git not pushed", async () => {
    const id = "nm099947";
    const { dir, bare } = await pushable(id);
    const before = await mainOf(bare);
    const putsBefore = dataPuts(id);
    standin.inject("ListObjectsV2", { status: 403, code: "AccessDenied", key: `${id}/objects/` });
    try {
      const r = await nemar(dir, ["dataset", "push"]);
      expect(r.code, r.log).toBe(1);
      expect(r.log).toMatch(/could not verify/i);
      expect(r.log).not.toMatch(/another size|not at the remote|not there/i);
      expect(r.log).not.toContain("--no-s3");
      // Refused before the copy: the stop says that nothing was sent or changed, not that the
      // git-annex branch records unchecked copies.
      expect(r.log).toContain("this run sent nothing and changed nothing in the location log");
      expect(r.log).not.toContain("records copies whose sizes at the remote were not checked");
      expect(r.log).toContain("Nothing was retracted");
      // The listing comes before the copy: the new file was not sent.
      expect(dataPuts(id)).toBe(putsBefore);
      expect(await mainOf(bare)).toBe(before);
    } finally {
      standin.clearFaults();
    }
  }, 240_000);

  test("a listing after the copy that answers 403: the stop says the branch records unchecked copies", async () => {
    const id = "nm099976";
    const { dir, bare } = await pushable(id);
    const before = await mainOf(bare);
    const putsBefore = dataPuts(id);
    // The listing before the copy is answered; the one after it, which decides, is refused.
    standin.inject("ListObjectsV2", {
      status: 403,
      code: "AccessDenied",
      key: `${id}/objects/`,
      after: 1,
    });
    try {
      const r = await nemar(dir, ["dataset", "push"]);
      expect(r.code, r.log).toBe(1);
      expect(r.log).toMatch(/could not verify/i);
      // c.edf went out, and the location log records it.
      expect(dataPuts(id)).toBeGreaterThan(putsBefore);
      expect(r.log).toContain(
        "git must not be pushed on its own: the git-annex branch records copies whose sizes at the remote were not checked",
      );
      expect(r.log).not.toContain("changed nothing in the location log");
      expect(r.log).not.toContain("--no-s3");
      expect(await mainOf(bare)).toBe(before);
    } finally {
      standin.clearFaults();
    }
  }, 240_000);

  /** The bucket the selected remote is pointed at in the two-store tests: not the listed one. */
  const OTHER_BUCKET = "nemar-other";

  /**
   * Point `nemar-s3` at another bucket and confirm it the way a person who trusts it would, so
   * the push's own vouching (git-annex 10.20261113 and later) has nothing left to refuse: what
   * stands between this remote and the listing of the backend's place is the check under test,
   * as on a git-annex without that gate.
   */
  async function pointElsewhere(dir: string): Promise<void> {
    await sh(
      dir,
      ["git", "annex", "enableremote", "nemar-s3", `bucket=${OTHER_BUCKET}`],
      DUMMY_AWS,
    );
    await trustRemote(dir);
    const fields = await sh(dir, ["git", "cat-file", "blob", "git-annex:remote.log"]);
    expect(fields).toContain(`bucket=${OTHER_BUCKET}`);
  }

  /** `git annex verifyremote nemar-s3`, confirmed with its nonce; nothing on a git-annex without it. */
  async function trustRemote(dir: string): Promise<void> {
    const asked = spawn(["git", "annex", "verifyremote", "nemar-s3"], {
      cwd: dir,
      env: { ...env, ...DUMMY_AWS },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(asked.stdout).text(),
      new Response(asked.stderr).text(),
      asked.exited,
    ]);
    const nonce = /--safe (\d+)/.exec(`${out}\n${err}`)?.[1];
    if (nonce) {
      await sh(dir, ["git", "annex", "verifyremote", "nemar-s3", "--safe", nonce], DUMMY_AWS);
    }
  }

  /** Run git with `input` on stdin. */
  async function gitWithInput(dir: string, args: string[], input: string): Promise<string> {
    const p = spawn(["git", ...args], {
      cwd: dir,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    p.stdin.write(input);
    p.stdin.end();
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
    return out.trim();
  }

  /**
   * Record, on this clone's git-annex branch, a later configuration of `nemar-s3` that names no
   * bucket: what a damaged or hand-edited `remote.log` leaves. Written with git plumbing, because
   * git-annex will not record it.
   */
  async function forgetBucket(dir: string): Promise<void> {
    const uuid = await remoteUuid(dir);
    const log = await sh(dir, ["git", "cat-file", "blob", "git-annex:remote.log"]);
    const line = log.split("\n").find((l) => l.startsWith(`${uuid} `));
    if (!line) throw new Error("no remote.log line for nemar-s3");
    const later = line
      .split(" ")
      .filter((token) => !token.startsWith("bucket="))
      .map((token) =>
        token.startsWith("timestamp=") ? `timestamp=${Date.now() / 1000 + 60}s` : token,
      )
      .join(" ");
    const blob = await gitWithInput(dir, ["hash-object", "-w", "--stdin"], `${log}\n${later}\n`);
    const tree = (await sh(dir, ["git", "ls-tree", "git-annex"]))
      .split("\n")
      .map((entry) => (entry.endsWith("\tremote.log") ? `100644 blob ${blob}\tremote.log` : entry))
      .join("\n");
    const newTree = await gitWithInput(dir, ["mktree"], `${tree}\n`);
    const commit = await sh(dir, [
      "git",
      "commit-tree",
      newTree,
      "-p",
      "git-annex",
      "-m",
      "remote.log without a bucket",
    ]);
    await sh(dir, ["git", "update-ref", "refs/heads/git-annex", commit]);
    await trustRemote(dir);
  }
  const annexBranch = (repo: string) => sh(repo, ["git", "rev-parse", "git-annex"]);

  /** Files git-annex has written to its journal and not yet committed to the branch. */
  const journal = (repo: string): string[] => {
    const dir = join(repo, ".git", "annex", "journal");
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  /** Every stand-in request about the dataset's prefix, of any operation and answer. */
  const S3_OPS = [
    "ListObjectsV2",
    "HeadObject",
    "GetObject",
    "PutObject",
    "CreateMultipartUpload",
    "UploadPart",
    "CompleteMultipartUpload",
    "AbortMultipartUpload",
    "DeleteObject",
    "DeleteObjects",
  ] as const;
  const s3Requests = (id: string) =>
    S3_OPS.flatMap((op) => standin.calls(op).filter((c) => c.key.startsWith(`${id}/`))).length;

  /**
   * What the clone's location log and remote configuration are, before a push. The journal must
   * be empty: any git-annex command the push runs, a read included, commits a pending journal
   * record to the branch, which would look like a write the push made.
   */
  async function logState(repo: string, bare: string, id: string) {
    expect(journal(repo), "the fixture left an uncommitted git-annex journal").toEqual([]);
    return {
      branch: await annexBranch(repo),
      bareBranch: await annexBranch(bare),
      journal: journal(repo),
      requests: s3Requests(id),
    };
  }

  /**
   * That a push wrote nothing to the location log, asserted on what matters rather than on the
   * git-annex branch's commit, which git-annex itself may move while it only reads (a commit of
   * its own journal or configuration) without that saying anything about a location log. Strictly: no key's location log on the branch differs, nothing waits in the
   * journal, the remote's `remote.log` configuration is the same apart from its timestamp, the
   * bare repository's git-annex branch did not move, and no request about the dataset reached the
   * stand-in. When the branch did move, what moved is printed and carried in every message.
   */
  async function expectNothingWritten(
    repo: string,
    bare: string,
    id: string,
    before: Awaited<ReturnType<typeof logState>>,
  ) {
    const after = await annexBranch(repo);
    let report = "the git-annex branch did not move";
    let changed: string[] = [];
    if (after !== before.branch) {
      changed = (await sh(repo, ["git", "diff", "--name-only", before.branch, after]))
        .split("\n")
        .filter(Boolean);
      report = `the git-annex branch moved ${before.branch}..${after}\n${await sh(repo, ["git", "diff", "--stat", before.branch, after])}\n${await sh(repo, ["git", "diff", before.branch, after])}`;
      console.log(`[upload-size-check] ${report}`);
    }
    const keyLog = /^[0-9a-f]{3}\/[0-9a-f]{3}\/[^/]+\.log(\.[a-z]+)?$/;
    expect(
      changed.filter((file) => keyLog.test(file)),
      report,
    ).toEqual([]);
    expect(journal(repo), report).toEqual(before.journal);
    const uuid = await remoteUuid(repo);
    const fieldsAt = async (ref: string) => {
      const fields = remoteLogFields(
        await sh(repo, ["git", "cat-file", "blob", `${ref}:remote.log`]),
        uuid,
      );
      fields?.delete("timestamp");
      return Object.fromEntries(fields ?? []);
    };
    expect(await fieldsAt(after), report).toEqual(await fieldsAt(before.branch));
    expect(await annexBranch(bare), report).toBe(before.bareBranch);
    expect(s3Requests(id), report).toBe(before.requests);
  }

  test("a remote that stores elsewhere: the listed place's objects are not recorded at it, nothing is pushed", async () => {
    const id = "nm099966";
    const path = "sub-01/eeg/a.edf";
    const { dir, bare } = await uploaded(id, { [path]: 4096 });
    await sh(dir, ["git", "push", "-q", "origin", "main", "git-annex"]);
    // The listed place holds the object at its size, and the log does not record it.
    const key = await sh(dir, ["git", "annex", "lookupkey", path]);
    await sh(dir, ["git", "annex", "setpresentkey", key, await remoteUuid(dir), "0"]);
    await pointElsewhere(dir);
    const before = await logState(dir, bare, id);
    const mainBefore = await mainOf(bare);

    const r = await nemar(dir, ["dataset", "push"]);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain(
      `nothing shows that the listing of s3://${BUCKET}/${id}/objects/ is of the place nemar-s3 stores to: this clone's git-annex branch records nemar-s3 (`,
    );
    expect(r.log).toContain(`bucket is ${OTHER_BUCKET}, expected ${BUCKET}`);
    expect(r.log).toContain("this run sent nothing and changed nothing in the location log");
    expect(await recordedAtRemote(dir)).toBe("");
    await expectNothingWritten(dir, bare, id, before);
    expect(r.log).toContain("Nothing was pushed to GitHub");
    expect(await mainOf(bare)).toBe(mainBefore);
  }, 240_000);

  test("a remote that stores elsewhere: a record the listed place does not show is not withdrawn", async () => {
    const id = "nm099967";
    const path = "sub-01/eeg/a.edf";
    const { dir, bare } = await uploaded(id, { [path]: 4096 });
    await sh(dir, ["git", "push", "-q", "origin", "main", "git-annex"]);
    // The object lives in the other bucket, where the remote now points; the listed place lacks it.
    const key = await objectKey(dir, id, path);
    standin.putObject(OTHER_BUCKET, key, standin.current(BUCKET, key)?.data ?? new Uint8Array(0));
    await deleteObject(key);
    await pointElsewhere(dir);
    const before = await logState(dir, bare, id);

    const r = await nemar(dir, ["dataset", "push"]);
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain(`bucket is ${OTHER_BUCKET}, expected ${BUCKET}`);
    expect(await recordedAtRemote(dir)).toBe(path);
    await expectNothingWritten(dir, bare, id, before);
  }, 240_000);

  test("a remote whose configuration cannot be read: nothing is written", async () => {
    const id = "nm099968";
    const path = "sub-01/eeg/a.edf";
    const { dir, bare } = await uploaded(id, { [path]: 4096 });
    await sh(dir, ["git", "push", "-q", "origin", "main", "git-annex"]);
    // A key the listing shows whole and the log does not record: a reconcile would record it.
    const key = await sh(dir, ["git", "annex", "lookupkey", path]);
    await sh(dir, ["git", "annex", "setpresentkey", key, await remoteUuid(dir), "0"]);
    // setpresentkey leaves its record in the journal. On 10.20261113 forgetBucket's
    // `verifyremote` commits it; 10.20251029 has no verifyremote, and the push's first git-annex
    // read committed this record, which read as a withdrawal the push wrote. Commit it here.
    await sh(dir, ["git", "annex", "merge"]);
    await forgetBucket(dir);
    const before = await logState(dir, bare, id);

    // The check refuses this state, naming the listed place; the stand-in's endpoint is pinned
    // as it is in the CLI's environment.
    const problem = await withTestEndpoint(standin.url, () =>
      listedPlaceProblem(dir, "nemar-s3", {
        bucket: BUCKET,
        prefix: `${id}/objects`,
        region: REGION,
      }),
    );
    expect(problem).toContain(
      `nothing shows that the listing of s3://${BUCKET}/${id}/objects/ is of the place nemar-s3 stores to`,
    );
    expect(problem).toContain(`bucket is unset, expected ${BUCKET}`);
    // Such a remote also stops `git annex info` (measured on 10.20261113 and 10.20251029), so the
    // push refuses before it opens the remote; a push that got further would meet the place
    // check, which refuses before any listing. Either way nothing is written to the location
    // log. The assertions below say what moved, if anything, and require that it was no location
    // log, no remote configuration, nothing pushed and no S3 request.
    const r = await nemar(dir, ["dataset", "push"]);
    expect(r.code, r.log).toBe(1);
    expect(r.log).not.toContain("Pushed to GitHub");
    expect(r.log).toMatch(
      /Not inside a git-annex dataset directory|is of the place nemar-s3 stores to/,
    );
    await expectNothingWritten(dir, bare, id, before);
  }, 240_000);

  test("writes the log cannot read back are said as such, with the fetch command, in a push", async () => {
    const id = "nm099973";
    const { dir, bare } = await withdrawable(id);
    await sh(dir, ["git", "push", "-q", "origin", "main", "git-annex"]);
    const bareAnnexBefore = await sh(bare, ["git", "rev-parse", "git-annex"]);
    const r = await withFault("remote 1", () =>
      nemar(dir, ["dataset", "push"], { PATH: `${FAULT.dir}:${env.PATH}` }),
    );
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain(
      "This run wrote 2 withdrawals to the location log and could not read them back, so whether they took is not known; re-running reads the log again.",
    );
    expect(r.log).toContain(
      "Of the files whose record may have been withdrawn, 1 has no content in this repository: fetch it with `git annex get -- 'sub-01/eeg/b.edf'`, then re-run.",
    );
    expect(r.log).not.toContain("Nothing was retracted");
    expect(await sh(bare, ["git", "rev-parse", "git-annex"])).toBe(bareAnnexBefore);
  }, 240_000);

  test("a push that ends incomplete and cannot read which content is here still prints the fetch command", async () => {
    const id = "nm099974";
    const { dir } = await withdrawable(id);
    await sh(dir, ["git", "push", "-q", "origin", "main", "git-annex"]);
    // The read of which files have content here, made for the incomplete verdict, fails: the
    // first such read after the reconcile's writes.
    const r = await withFault("here 1", () =>
      nemar(dir, ["dataset", "push"], { PATH: `${FAULT.dir}:${env.PATH}` }),
    );
    expect(r.code, r.log).toBe(1);
    expect(r.log).toContain("1 of 3 annexed files are not recorded at nemar-s3");
    expect(r.log).toContain(
      "At least 1 of the missing files has no content in this repository; get the content from another copy of the dataset with `git annex get --not --in nemar-s3`, then re-run.",
    );
  }, 240_000);

  test("with AWS keys from the environment the push says sizes were not checked, and lists nothing", async () => {
    const id = "nm099948";
    const { dir, bare } = await pushable(id);
    NO_UPLOAD_CREDENTIALS.add(id);
    const listedBefore = inventoryCalls(id).length;
    const r = await nemar(dir, ["dataset", "push"], DUMMY_AWS);
    expect(r.code, r.log).toBe(0);
    expect(r.log).toContain("Falling back to environment credentials");
    expect(r.log).toContain("object sizes at the remote were NOT checked");
    expect(r.log).toContain("AWS credentials from the environment");
    // The account is signed in and the credentials request failed: no advice to sign in.
    expect(r.log).toContain("NEMAR's upload credentials could not be obtained");
    expect(r.log).not.toContain("nemar auth login");
    expect(r.log).not.toContain("size-checked");
    // No listing is taken with the environment's keys.
    expect(inventoryCalls(id).length).toBe(listedBefore);
    expect(await mainOf(bare)).toBe(await mainOf(dir));
  }, 240_000);
});

describe("the place check reads the remote's whole recorded configuration", () => {
  // A repository holding only a git-annex branch whose remote.log is the line under test, and the
  // uuid enabled for nemar-s3: what `listedPlaceProblem` reads, with no git-annex involved. AWS's
  // own endpoint, as in production (the test seam unset).
  const UUID = "8a1f3c2e-0000-4000-8000-00000000c0de";
  const LISTED = { bucket: "nemar", prefix: "nm000133/objects", region: "us-east-2" };
  const BASE =
    "autoenable=true bucket=nemar datacenter=us-east-2 encryption=none fileprefix=nm000133/objects/ host=s3.amazonaws.com port=80 protocol=https signature=v4 storageclass=STANDARD type=S3";
  // What `buildS3RemoteArgs` passes today, as `initremote` records it (no host or port).
  const CONFIGURED =
    "type=S3 encryption=none bucket=nemar fileprefix=nm000133/objects/ datacenter=us-east-2 signature=v4 autoenable=true protocol=https partsize=1GiB publicurl=https://nemar.s3.us-east-2.amazonaws.com storageclass=STANDARD";
  let n = 0;

  async function placeOf(line: string, config: Record<string, string> = {}) {
    n += 1;
    const dir = join(scratch.root, `place-${n}`);
    mkdirSync(dir, { recursive: true });
    await sh(dir, ["git", "init", "-q"]);
    await sh(dir, ["git", "config", "remote.nemar-s3.annex-uuid", UUID]);
    for (const [key, value] of Object.entries(config)) await sh(dir, ["git", "config", key, value]);
    const log = `${UUID} ${line} name=nemar-s3 timestamp=1700000000s\n`;
    const write = (args: string[], input: string) => {
      const p = Bun.spawnSync(["git", ...args], { cwd: dir, env, stdin: Buffer.from(input) });
      if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
      return p.stdout.toString().trim();
    };
    const blob = write(["hash-object", "-w", "--stdin"], log);
    const tree = write(["mktree"], `100644 blob ${blob}\tremote.log\n`);
    const commit = await sh(dir, ["git", "commit-tree", tree, "-m", "remote.log under test"]);
    await sh(dir, ["git", "update-ref", "refs/heads/git-annex", commit]);
    return withTestEndpoint(null, () => listedPlaceProblem(dir, "nemar-s3", LISTED));
  }

  const legitimate: Array<[string, string]> = [
    ["the fleet's recorded line (host, port 80, protocol, storageclass)", BASE],
    [
      "the fleet's line with part size and public URL",
      `${BASE} partsize=1GiB publicurl=https://nemar.s3.us-east-2.amazonaws.com`,
    ],
    ["the fleet's line with a part size", `${BASE} partsize=1GiB`],
    [
      "the fleet's line with a public URL",
      `${BASE} publicurl=https://nemar.s3.us-east-2.amazonaws.com`,
    ],
    ["today's configure arguments, no host or port", CONFIGURED],
    ["a part size changed by enableremote", CONFIGURED.replace("partsize=1GiB", "partsize=6MiB")],
    [
      "a public URL followed by the prefix",
      CONFIGURED.replace(
        "publicurl=https://nemar.s3.us-east-2.amazonaws.com",
        "publicurl=https://nemar.s3.us-east-2.amazonaws.com/nm000133/objects",
      ),
    ],
    ["AWS's host on port 443", BASE.replace("port=80", "port=443")],
  ];
  for (const [label, line] of legitimate) {
    test(`same place: ${label}`, async () => {
      expect(await placeOf(line)).toBeNull();
    });
  }

  const refused: Array<[string, string, string]> = [
    [
      "another S3 service's host, same bucket and prefix",
      BASE.replace("host=s3.amazonaws.com", "host=s3.other.example"),
      "host=s3.other.example is not expected",
    ],
    ["another port", BASE.replace("port=80", "port=9000"), "port=9000 is not expected"],
    ["an export remote", `${CONFIGURED} exporttree=yes`, "exporttree=yes is not expected"],
    ["an import remote", `${CONFIGURED} importtree=yes`, "importtree=yes is not expected"],
    [
      "another bucket",
      CONFIGURED.replace("bucket=nemar", "bucket=other"),
      "bucket is other, expected nemar",
    ],
    [
      "another prefix",
      CONFIGURED.replace("nm000133/objects/", "nm000134/objects/"),
      "fileprefix is nm000134/objects/, expected nm000133/objects/",
    ],
    [
      "another region",
      CONFIGURED.replace("datacenter=us-east-2", "datacenter=us-west-2"),
      "datacenter is us-west-2, expected us-east-2",
    ],
  ];
  for (const [label, line, why] of refused) {
    test(`another place: ${label}`, async () => {
      const problem = await placeOf(line);
      expect(problem).toContain(
        "nothing shows that the listing of s3://nemar/nm000133/objects/ is of the place nemar-s3 stores to",
      );
      expect(problem).toContain(why);
    });
  }

  test("a sameas remote, whose configuration is another remote's, is not read", async () => {
    const problem = await placeOf(CONFIGURED, {
      "remote.nemar-s3.annex-config-uuid": "11111111-2222-4333-8444-555555555555",
    });
    expect(problem).toContain("a sameas remote");
  });
});
