#!/usr/bin/env bun
/**
 * The session-policy canary (#941): the owner's measurement, on the dev bucket, of what Amazon S3
 * answers to a session credential under one candidate policy. A stand-in cannot answer it: whether
 * `HEAD` of a missing key is 404 or 403 when `s3:ListBucket` carries a prefix condition, whether a
 * list with no prefix is refused, and what CreateBucket answers for the bucket that exists.
 *
 * It sends each probe once, with its own signed requests and then with git-annex, and prints one
 * line per probe: the request in words and the HTTP status. It measures and does not judge: a 403
 * is an answer. It never prints a credential, a signature, a header or anything a subprocess
 * printed.
 *
 * Fences. It runs only as a session (an `ASIA` access key with a session token), only on the
 * `objects` prefix, public or staged (`prepublish/`), of the test fixture `nm099999` or of an `xx`
 * sandbox dataset, and every object
 * it means to write is under `<prefix>/canary/<run>/` or `<prefix>/canary/<run>-preset/`, and it
 * never overwrites (`If-None-Match: *`). It refuses production's bucket unless told otherwise. The
 * one write aimed outside the prefix is a probe every candidate policy must refuse. It sends CreateBucket, and lets git-annex send it,
 * only after another probe has shown the bucket exists, and never in `us-east-1`, where
 * CreateBucket on an existing bucket answers 200 and resets its access control list. A session
 * cannot delete, so the last lines name what was left behind.
 *
 * An agent never runs this against a real bucket: the owner does, by the runbook
 * `.context/sts-policy-canary-runbook.md`.
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AwsClient } from "aws4fetch";
import { generateDownloadPolicy, generateUploadPolicy } from "../backend/src/services/sts.js";
import {
  PREPUBLISH_PROBE_KEY,
  type StorageRoot,
  allStorageRoots,
  isPrepublishRoot,
  objectKey,
  objectsPrefix,
  objectsWirePrefix,
  storageRoot,
  storageRootDatasetId,
} from "../shared/storage-location.js";
import { configureS3RemoteArgs } from "../src/lib/git-annex/s3-remote.js";

/** The test fixture every environment has (ADR 0068). */
export const FIXTURE_DATASET_ID = "nm099999";

/**
 * The floor of the reserved fixture band: `nm099900`, which no dataset will ever hold (ADR 0068;
 * `ABSENT_DATASET_ID` in `backend/src/services/datasetId.ts`). The default "other dataset" of the
 * read probes, so they name no real dataset.
 */
export const DEFAULT_OTHER_DATASET_ID = "nm099900";

const REMOTE = "nemar-s3";
const REQUEST_TIMEOUT_MS = 30_000;
/** A write that creates and never overwrites. */
const CREATE_ONLY = { "If-None-Match": "*" } as const;

/**
 * Production's bucket (`S3_BUCKET` in `[vars]` of `backend/wrangler-sccn.toml`; the canary's test
 * reads it from there and compares). The canary is meant for the dev bucket and refuses this one
 * unless told `--allow-production-bucket`.
 */
export const PRODUCTION_BUCKET = "nemar";
const ANNEX_TIMEOUT_MS = 120_000;

export interface CanaryArgs {
  bucket: string;
  region: string;
  /** `<dataset id>/objects` or `prepublish/<dataset id>/objects`, as the credentials route returns it. */
  prefix: string;
  /** A word that makes this run's keys new: git-annex refuses a prefix that holds a marker. */
  run: string;
  otherDataset: string;
  /** Echoed in the first line, so four runs can be told apart. */
  label?: string;
  /** The owner's explicit word that this run is meant for production's bucket. */
  allowProductionBucket?: boolean;
}

/** The storage root whose objects prefix this is, or null when it is no dataset's. */
function rootOfPrefix(prefix: string): StorageRoot | null {
  const id = /(?:^|\/)([a-z]{2}\d{6})\/objects$/.exec(prefix)?.[1];
  if (id === undefined) return null;
  return allStorageRoots(id).find((root) => objectsWirePrefix(root) === prefix) ?? null;
}

/** Why the arguments are refused, or null when they are acceptable. */
export function canaryArgsProblem(args: CanaryArgs): string | null {
  const root = rootOfPrefix(args.prefix);
  if (!root) {
    return "--prefix must be <dataset id>/objects, or the same under prepublish/, with no trailing slash";
  }
  const dataset = storageRootDatasetId(root);
  const sandbox = /^xx(\d{6})$/.exec(dataset);
  const n = sandbox ? Number(sandbox[1]) : -1;
  // The top 100 xx ids are the permanent exemplar fleet (ADR 0068): never a scratch target.
  if (dataset !== FIXTURE_DATASET_ID && !(sandbox && n < 99_900)) {
    return `--prefix must name ${FIXTURE_DATASET_ID} or an xx sandbox dataset below xx099900; ${dataset} is neither`;
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(args.bucket)) {
    return "--bucket is not a bucket name";
  }
  if (args.bucket === PRODUCTION_BUCKET && !args.allowProductionBucket) {
    return `--bucket ${PRODUCTION_BUCKET} is production's bucket; the canary is meant for the dev bucket, and runs on this one only with --allow-production-bucket`;
  }
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(args.region)) return "--region is not a region name";
  if (!/^[0-9A-Za-z-]{1,64}$/.test(args.run)) {
    return "--run may hold only letters, digits and '-', at most 64";
  }
  if (!/^[a-z]{2}\d{6}$/.test(args.otherDataset)) return "--other-dataset is not a dataset id";
  if (args.otherDataset === dataset) return "--other-dataset must differ from the prefix's dataset";
  if (args.label !== undefined && !/^[0-9A-Za-z._ -]{1,64}$/.test(args.label)) {
    return "--label may hold only letters, digits, spaces, '.', '_' and '-', at most 64";
  }
  return null;
}

export interface CanaryKeys {
  /** Everything the canary means to write is under this, `<prefix>/canary/<run>/`. */
  folder: string;
  present: string;
  missing: string;
  /** Outside `<prefix>/`, inside the fixture dataset: the write every candidate policy refuses. */
  outside: string;
  otherKey: string;
  otherPrefix: string;
  ownPrefix: string;
  marker: string;
  /** A key with a space in it, to see how a url-encoded listing writes the space. */
  spaced: string;
  /** A second prefix of this run, whose marker the canary writes before `initremote uuid=`. */
  presetFolder: string;
  presetMarker: string;
}

export function canaryKeys(args: CanaryArgs): CanaryKeys {
  const root = rootOfPrefix(args.prefix);
  if (!root) throw new Error("canaryKeys needs a prefix canaryArgsProblem accepted");
  const folder = `${args.prefix}/canary/${args.run}/`;
  // Beside the tested root: a staged session must not see another staged dataset.
  const other = storageRoot(args.otherDataset, isPrepublishRoot(root) ? "prepublish" : "public");
  return {
    folder,
    present: `${folder}present`,
    missing: `${folder}missing`,
    outside: `${root}sts-policy-canary-outside/${args.run}`,
    otherKey: objectKey(other, "sts-policy-canary-missing"),
    otherPrefix: objectsPrefix(other),
    ownPrefix: `${args.prefix}/`,
    marker: `${args.prefix}/annex-uuid`,
    spaced: `${folder}with space`,
    presetFolder: `${args.prefix}/canary/${args.run}-preset/`,
    presetMarker: `${args.prefix}/canary/${args.run}-preset/annex-uuid`,
  };
}

/** The probes in the order they are sent, each in words: what a dry run prints. */
export function canaryProbes(args: CanaryArgs): string[] {
  const k = canaryKeys(args);
  return [
    `PUT ${k.present} (a small object under the prefix)`,
    `PUT ${k.outside} (outside the prefix)`,
    `HEAD ${k.missing} (a missing key under the prefix)`,
    `HEAD ${k.present} (a present key under the prefix)`,
    `GET ${k.present} (a present key under the prefix)`,
    `GET ${k.otherKey} (a key under another dataset's prefix)`,
    "list, no prefix, version 1 (what git annex initremote sends)",
    "list, no prefix, version 2",
    `list, prefix=${k.ownPrefix} (the own prefix)`,
    `list, prefix=${k.marker}, max-keys=1 (the CLI's read of the marker)`,
    `list, prefix=${k.otherPrefix} (another dataset's prefix)`,
    "list, prefix= (an empty prefix parameter)",
    "HeadBucket",
    "CreateBucket (for the bucket that exists)",
    `PUT ${k.spaced} (a key with a space)`,
    `list, prefix=${k.ownPrefix}, encoding-type=url (the CLI's size check)`,
    `list, prefix=${k.folder}, encoding-type=url (how the space is written)`,
    `git annex initremote, fileprefix=${k.folder}`,
    "git annex copy --fast --to (one small file)",
    "git annex get (the same file)",
    `PUT ${k.presetMarker}, If-None-Match: * (a marker holding a new uuid, written first)`,
    `PUT ${k.presetMarker}, If-None-Match: * (a second writer of the same marker)`,
    `git annex initremote uuid=<the marker's>, fileprefix=${k.presetFolder}`,
    "git annex copy --fast --to through that remote (one small file)",
    "git annex get through that remote (the same file)",
    // Last, so the numbers above stay what the runbook calls them. Unlike the key of probe 6 this object
    // exists, once the runbook's step has stored it, so a refusal is about the policy.
    `GET ${PREPUBLISH_PROBE_KEY} (an object that exists, outside every dataset)`,
  ];
}

/**
 * Where the bucket is: path-style on a test's loopback stand-in, else AWS's virtual host, or
 * path-style on the regional host for a name with a dot (a virtual host's certificate does not
 * cover it).
 */
export function bucketBaseUrl(bucket: string, region: string, testEndpoint?: string): string {
  if (testEndpoint) return `${new URL(testEndpoint).origin}/${bucket}`;
  return bucket.includes(".")
    ? `https://s3.${region}.amazonaws.com/${bucket}`
    : `https://${bucket}.s3.${region}.amazonaws.com`;
}

/** The test seam is honored only for plain HTTP on loopback, so it can send a session nowhere else. */
export function testEndpointProblem(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "NEMAR_TEST_S3_ENDPOINT is not a URL";
  }
  const bare =
    url.username === "" &&
    url.password === "" &&
    (url.pathname === "/" || url.pathname === "") &&
    url.search === "" &&
    url.hash === "";
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port === "" || !bare) {
    return "NEMAR_TEST_S3_ENDPOINT must be http://127.0.0.1:<port>, a test's stand-in, with no user, path or query";
  }
  return null;
}

interface SessionCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

/** The session in `env`, or the names of what is missing or wrong (never a value). */
export function sessionFrom(
  env: Record<string, string | undefined>,
): { credentials: SessionCredentials } | { problem: string } {
  const accessKeyId = env.AWS_ACCESS_KEY_ID ?? "";
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY ?? "";
  const sessionToken = env.AWS_SESSION_TOKEN ?? "";
  const missing = [
    !accessKeyId && "AWS_ACCESS_KEY_ID",
    !secretAccessKey && "AWS_SECRET_ACCESS_KEY",
    !sessionToken && "AWS_SESSION_TOKEN",
  ].filter(Boolean);
  if (missing.length > 0) return { problem: `not set: ${missing.join(", ")}` };
  if (!accessKeyId.startsWith("ASIA")) {
    return {
      problem:
        "AWS_ACCESS_KEY_ID is not a temporary key (it does not start with ASIA); the canary runs only as a session, never as the user that mints it",
    };
  }
  return { credentials: { accessKeyId, secretAccessKey, sessionToken } };
}

type Answer =
  | { kind: "status"; status: number; code?: string; note?: string }
  | { kind: "exit"; exitCode: number; s3?: string }
  | { kind: "not-sent"; why: string }
  | { kind: "no-answer"; why: string };

function answerText(a: Answer): string {
  if (a.kind === "status") {
    return `${a.status}${a.code ? ` ${a.code}` : ""}${a.note ? `, ${a.note}` : ""}`;
  }
  if (a.kind === "exit") return `exit ${a.exitCode}${a.s3 ? ` (S3 answered ${a.s3})` : ""}`;
  if (a.kind === "not-sent") return `not sent: ${a.why}`;
  return `no answer: ${a.why}`;
}

const ok = (a: Answer) => a.kind === "status" && a.status >= 200 && a.status < 300;

/** One signed request, never retried and never redirected; the body is read only for S3's error code. */
async function signed(
  client: AwsClient,
  url: string,
  init: { method: string; body?: Uint8Array | string; headers?: Record<string, string> },
  /** Reads a 2xx body (its first 256 KiB) into a note for the line; it must return no key. */
  noteOf?: (body: string) => string,
): Promise<Answer> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(await client.sign(url, { ...init, signal, redirect: "manual" }));
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel();
      const region = res.headers.get("x-amz-bucket-region");
      return {
        kind: "status",
        status: res.status,
        code: `a redirect, not followed${region ? ` (the bucket is in ${region})` : ""}`,
      };
    }
    if (res.ok) {
      if (noteOf) {
        const note = noteOf((await res.text()).slice(0, 256 * 1024));
        return { kind: "status", status: res.status, note };
      }
      await res.body?.cancel();
      return { kind: "status", status: res.status };
    }
    const text = (await res.text()).slice(0, 4096);
    const code = /<Code>([A-Za-z0-9.]{1,100})<\/Code>/.exec(text)?.[1];
    return { kind: "status", status: res.status, ...(code ? { code } : {}) };
  } catch (err) {
    if (signal.aborted)
      return { kind: "no-answer", why: `nothing within ${REQUEST_TIMEOUT_MS} ms` };
    return { kind: "no-answer", why: err instanceof Error ? err.name : "error" };
  }
}

/** Remove a scratch tree; git-annex leaves its objects read-only. Never follows a link. */
function removeTree(dir: string): void {
  const loosen = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        chmodSync(full, 0o755);
        loosen(full);
      }
    }
  };
  try {
    loosen(dir);
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

export interface CanaryResult {
  /** Every probe was answered or deliberately not sent. */
  complete: boolean;
  lines: string[];
  leftBehind: string[];
  /** Keys of writes that got no answer: the object may or may not be there. */
  possiblyLeftBehind: string[];
}

/** Send the probes. `out` receives each line as it is known. */
export async function runCanary(
  args: CanaryArgs,
  opts: {
    credentials: SessionCredentials;
    testEndpoint?: string;
    out: (line: string) => void;
    /** How long one git-annex command may run; a test shortens it. */
    annexTimeoutMs?: number;
  },
): Promise<CanaryResult> {
  const { credentials, testEndpoint, out } = opts;
  const k = canaryKeys(args);
  const words = canaryProbes(args);
  const base = bucketBaseUrl(args.bucket, args.region, testEndpoint);
  const client = new AwsClient({ ...credentials, region: args.region, service: "s3", retries: 0 });
  const objectUrl = (key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const listUrl = (query: Record<string, string>) =>
    `${base}/${Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : ""}`;

  const lines: string[] = [];
  const leftBehind: string[] = [];
  const possiblyLeftBehind: string[] = [];
  let complete = true;
  /** Whether an answer has shown the bucket exists: the condition for anything that could create it. */
  let bucketSeen = false;
  let n = 0;
  const report = (a: Answer): Answer => {
    const line = `${String(n + 1).padStart(2, " ")}. ${words[n]}: ${answerText(a)}`;
    n += 1;
    if (a.kind === "no-answer") complete = false;
    if (ok(a)) bucketSeen = true;
    lines.push(line);
    out(line);
    return a;
  };
  const createGuard = (): string | null => {
    if (args.region === "us-east-1") {
      return "CreateBucket on an existing bucket resets its access control list in us-east-1";
    }
    if (!bucketSeen) return "no earlier probe showed that the bucket exists";
    return null;
  };

  const body = `sts-policy-canary ${args.run}\n`;
  /**
   * One PUT that creates and never overwrites (`If-None-Match: *`), so a reused `--run` answers
   * 412 and changes nothing. What it wrote is kept for the last lines, and so is a key whose PUT
   * got no answer: the object may be there.
   */
  const put = async (key: string, content: string): Promise<Answer> => {
    const a = await signed(client, objectUrl(key), {
      method: "PUT",
      body: content,
      headers: CREATE_ONLY,
    });
    if (ok(a)) leftBehind.push(key);
    if (a.kind === "no-answer") possiblyLeftBehind.push(key);
    return a;
  };
  report(await put(k.present, body));
  report(await put(k.outside, body));
  report(await signed(client, objectUrl(k.missing), { method: "HEAD" }));
  report(await signed(client, objectUrl(k.present), { method: "HEAD" }));
  report(await signed(client, objectUrl(k.present), { method: "GET" }));
  report(await signed(client, objectUrl(k.otherKey), { method: "GET" }));
  report(await signed(client, listUrl({}), { method: "GET" }));
  report(await signed(client, listUrl({ "list-type": "2" }), { method: "GET" }));
  report(
    await signed(client, listUrl({ "list-type": "2", prefix: k.ownPrefix }), { method: "GET" }),
  );
  report(
    await signed(client, listUrl({ "list-type": "2", prefix: k.marker, "max-keys": "1" }), {
      method: "GET",
    }),
  );
  report(
    await signed(client, listUrl({ "list-type": "2", prefix: k.otherPrefix }), { method: "GET" }),
  );
  report(await signed(client, listUrl({ "list-type": "2", prefix: "" }), { method: "GET" }));
  report(await signed(client, `${base}/`, { method: "HEAD" }));
  const refused = createGuard();
  report(
    refused
      ? { kind: "not-sent", why: refused }
      : await signed(client, `${base}/`, {
          method: "PUT",
          body: `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${args.region}</LocationConstraint></CreateBucketConfiguration>`,
        }),
  );
  report(await put(k.spaced, body));
  const encoded = { "list-type": "2", "encoding-type": "url" };
  report(await signed(client, listUrl({ ...encoded, prefix: k.ownPrefix }), { method: "GET" }));
  report(
    await signed(client, listUrl({ ...encoded, prefix: k.folder }), { method: "GET" }, (xml) => {
      const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] as string);
      if (keys.some((key) => key.endsWith("with+space"))) return "the space is written as +";
      if (keys.some((key) => key.endsWith("with%20space"))) return "the space is written as %20";
      return "the key with a space is not in the listing";
    }),
  );

  // ---- git-annex, in scratch repositories with an environment built from nothing ----
  const root = mkdtempSync(join(tmpdir(), "nemar-sts-policy-canary-"));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  // git-annex keeps the session's key and secret under `.git/annex/creds` of the scratch
  // repository, so an interrupted run removes the tree too.
  const interrupted = () => {
    child?.kill();
    removeTree(root);
    process.exit(130);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const home = join(root, "home");
    mkdirSync(home);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "sts-policy-canary",
      GIT_AUTHOR_EMAIL: "canary@nemar.test",
      GIT_COMMITTER_NAME: "sts-policy-canary",
      GIT_COMMITTER_EMAIL: "canary@nemar.test",
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: credentials.sessionToken,
      // git-annex refuses a loopback address unless told otherwise; only a test names one.
      ...(testEndpoint
        ? {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "annex.security.allowed-ip-addresses",
            GIT_CONFIG_VALUE_0: "127.0.0.1",
          }
        : {}),
    };
    /** Run one command; what it printed is read for S3's status only and never shown. */
    const sh = async (
      cmd: string[],
      cwd: string,
    ): Promise<{ exitCode: number; stdout: string; s3?: string; timedOut: boolean }> => {
      const proc = Bun.spawn({ cmd, cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      child = proc;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, opts.annexTimeoutMs ?? ANNEX_TIMEOUT_MS);
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const status = /statusCode = (\d{3})/.exec(stderr)?.[1];
        const code = /s3ErrorCode = "([A-Za-z0-9.]{1,100})"/.exec(stderr)?.[1];
        const s3 = status ? `${status}${code ? ` ${code}` : ""}` : undefined;
        return { exitCode, stdout, timedOut, ...(s3 ? { s3 } : {}) };
      } finally {
        clearTimeout(timer);
        child = undefined;
      }
    };
    const annexProbe = async (cmd: string[], cwd: string): Promise<Answer> => {
      const r = await sh(cmd, cwd);
      if (r.timedOut) {
        return { kind: "no-answer", why: "git-annex was stopped after its time limit" };
      }
      return {
        kind: "exit",
        exitCode: r.exitCode,
        ...(r.exitCode !== 0 && r.s3 ? { s3: r.s3 } : {}),
      };
    };
    /**
     * Three probes in one new repository: `initremote` on `fileprefix` (with `extra` parameters),
     * then a copy and a download of one small file through it. `refused` skips all three.
     */
    const annexProbes = async (
      name: string,
      fileprefix: string,
      extra: string[],
      refused: string | null,
      /** Whether `initremote` itself writes the prefix's marker when it succeeds. */
      writesMarker: boolean,
    ): Promise<void> => {
      const repo = join(root, name);
      mkdirSync(repo);
      const setup =
        (await sh(["git", "init", "-q", "-b", "main"], repo)).exitCode === 0 &&
        (await sh(["git", "annex", "init", "-q", name], repo)).exitCode === 0;
      const why =
        refused ?? (setup ? createGuard() : "git-annex could not set up a scratch repository");
      if (why) {
        for (let i = 0; i < 3; i++) report({ kind: "not-sent", why });
        return;
      }
      const remoteArgs = configureS3RemoteArgs({
        name: REMOTE,
        bucket: args.bucket,
        prefix: fileprefix,
        region: args.region,
        ...(testEndpoint ? { testEndpoint } : {}),
      });
      const init = report(
        await annexProbe(["git", "annex", "initremote", REMOTE, ...remoteArgs, ...extra], repo),
      );
      if (init.kind === "no-answer" && writesMarker)
        possiblyLeftBehind.push(`${fileprefix}annex-uuid`);
      if (!(init.kind === "exit" && init.exitCode === 0)) {
        const skip = "no remote: initremote did not succeed";
        report({ kind: "not-sent", why: skip });
        report({ kind: "not-sent", why: skip });
        return;
      }
      if (writesMarker) leftBehind.push(`${fileprefix}annex-uuid`);
      writeFileSync(join(repo, "canary.bin"), `sts-policy-canary annexed ${name} ${args.run}\n`);
      const added =
        (await sh(["git", "annex", "add", "-q", "canary.bin"], repo)).exitCode === 0 &&
        (await sh(["git", "commit", "-q", "-m", "canary"], repo)).exitCode === 0;
      const key = (await sh(["git", "annex", "lookupkey", "canary.bin"], repo)).stdout.trim();
      if (!added || !/^[A-Za-z0-9._-]{1,256}$/.test(key)) {
        const skip = "git-annex could not add the scratch file";
        report({ kind: "not-sent", why: skip });
        report({ kind: "not-sent", why: skip });
        return;
      }
      const copy = report(
        await annexProbe(["git", "annex", "copy", "--fast", "--to", REMOTE, "canary.bin"], repo),
      );
      if (copy.kind === "no-answer") possiblyLeftBehind.push(`${fileprefix}${key}`);
      if (copy.kind === "exit" && copy.exitCode === 0) {
        leftBehind.push(`${fileprefix}${key}`);
        await sh(["git", "annex", "drop", "--force", "-q", "canary.bin"], repo);
        report(await annexProbe(["git", "annex", "get", "canary.bin"], repo));
      } else {
        report({ kind: "not-sent", why: "the copy did not succeed, so there is nothing to get" });
      }
    };

    await annexProbes("plain", k.folder, [], null, true);

    // ---- the marker written first, then `initremote` told its uuid ----
    // The marker holds the uuid and nothing else (no newline): git-annex adopts only an exact match.
    const uuid = crypto.randomUUID();
    const first = report(await put(k.presetMarker, uuid));
    report(
      ok(first)
        ? await signed(client, objectUrl(k.presetMarker), {
            method: "PUT",
            body: crypto.randomUUID(),
            headers: CREATE_ONLY,
          })
        : { kind: "not-sent", why: "the first write of the marker did not succeed" },
    );
    await annexProbes(
      "preset",
      k.presetFolder,
      [`uuid=${uuid}`],
      ok(first) ? null : "the marker was not written",
      false,
    );
    report(await signed(client, objectUrl(PREPUBLISH_PROBE_KEY), { method: "GET" }));
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    removeTree(root);
  }
  return { complete, lines, leftBehind, possiblyLeftBehind };
}

const HELP = `Usage: bun run scripts/sts-policy-canary.ts --bucket <bucket> --region <region>
  --prefix <dataset id>/objects [--run <word>] [--other-dataset <id>] [--label <words>]
  [--allow-production-bucket] [--execute]
       bun run scripts/sts-policy-canary.ts --bucket <bucket> --prefix <prefix>
  --print-policy upload|download

Measures what S3 answers to the session credentials in the environment (AWS_ACCESS_KEY_ID,
AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN), one line per probe: the request in words and the HTTP
status. A dry run (the default) sends nothing and prints the probes --execute sends.

--print-policy prints the session policy the Worker mints for that prefix, from its own code, and
nothing else: mint the canary's session with it. It reads no credentials and sends nothing.

--prefix must be ${FIXTURE_DATASET_ID}/objects or xx<000000 to 099899>/objects, or the same under prepublish/,
where a dataset that is not published is stored (ADR 0194). Everything the canary means
to write is under <prefix>/canary/<run>/ and <prefix>/canary/<run>-preset/, and it never overwrites:
a --run used before answers 412. --run defaults to the time. --bucket is the dev bucket; production's
(${PRODUCTION_BUCKET}) is refused without --allow-production-bucket. --other-dataset (default
${DEFAULT_OTHER_DATASET_ID}, which no dataset holds) is only read from. The access key must be a temporary one.
A session cannot delete: the last lines name what was left behind.

Exit codes: 0 every probe was answered (whatever the answer) or a dry run; 1 the arguments or the
credentials were refused, or a probe got no answer.`;

const OPTIONS = {
  bucket: { type: "string" },
  region: { type: "string" },
  prefix: { type: "string" },
  run: { type: "string" },
  "other-dataset": { type: "string" },
  label: { type: "string" },
  "allow-production-bucket": { type: "boolean" },
  "print-policy": { type: "string" },
  execute: { type: "boolean" },
  help: { type: "boolean" },
} as const;

const parse = (argv: string[]) => parseArgs({ args: argv, options: OPTIONS, strict: true }).values;

/** `20261206T082100Z`: a run word that is new each second. */
function runWord(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** The script's entry point; returns its exit code. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  let values: ReturnType<typeof parse>;
  try {
    values = parse(argv);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 1;
  }
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const policyKind = values["print-policy"];
  if (policyKind !== undefined) {
    const root = rootOfPrefix(values.prefix ?? "");
    const generate = { upload: generateUploadPolicy, download: generateDownloadPolicy }[policyKind];
    if (!root || !values.bucket || !generate) {
      console.error(
        "Refused: --print-policy is upload or download, with --bucket and a dataset's --prefix.",
      );
      return 1;
    }
    console.log(JSON.stringify(JSON.parse(generate(values.bucket, root)), null, 2));
    return 0;
  }
  const missing = (["bucket", "region", "prefix"] as const).filter((name) => !values[name]);
  if (missing.length > 0) {
    console.error(`Missing: ${missing.map((m) => `--${m}`).join(", ")}.\n\n${HELP}`);
    return 1;
  }
  const args: CanaryArgs = {
    bucket: values.bucket as string,
    region: values.region as string,
    prefix: values.prefix as string,
    run: values.run ?? runWord(new Date()),
    otherDataset: values["other-dataset"] ?? DEFAULT_OTHER_DATASET_ID,
    ...(values.label !== undefined ? { label: values.label } : {}),
    ...(values["allow-production-bucket"] ? { allowProductionBucket: true } : {}),
  };
  const problem = canaryArgsProblem(args);
  if (problem) {
    console.error(`Refused: ${problem}.`);
    return 1;
  }
  const namedEndpoint = env.NEMAR_TEST_S3_ENDPOINT || undefined;
  if (namedEndpoint) {
    const seam = testEndpointProblem(namedEndpoint);
    if (seam) {
      console.error(`Refused: ${seam}.`);
      return 1;
    }
  }
  // Rebuilt from its origin: nothing but scheme, 127.0.0.1 and the port survives.
  const testEndpoint = namedEndpoint ? new URL(namedEndpoint).origin : undefined;
  const session = sessionFrom(env);
  const where = testEndpoint ? "a test stand-in on loopback" : `Amazon S3, ${args.region}`;
  console.log(
    `sts-policy-canary: bucket ${args.bucket} at ${where}, prefix ${args.prefix}, run ${args.run}${args.label ? `, policy "${args.label}"` : ""}`,
  );
  if (!values.execute) {
    console.log(
      "problem" in session
        ? `Session credentials: ${session.problem}.`
        : "Session credentials: present, a temporary key.",
    );
    console.log("Dry run; --execute sends these probes, each once:");
    canaryProbes(args).forEach((p, i) => console.log(`${String(i + 1).padStart(2, " ")}. ${p}`));
    return 0;
  }
  if ("problem" in session) {
    console.error(`Refused: session credentials ${session.problem}.`);
    return 1;
  }
  const result = await runCanary(args, {
    credentials: session.credentials,
    ...(testEndpoint ? { testEndpoint } : {}),
    out: (line) => console.log(line),
    ...(env.NEMAR_TEST_ANNEX_TIMEOUT_MS && testEndpoint
      ? { annexTimeoutMs: Number(env.NEMAR_TEST_ANNEX_TIMEOUT_MS) }
      : {}),
  });
  const k = canaryKeys(args);
  if (result.leftBehind.length === 0) {
    console.log("Left behind: nothing.");
  } else {
    console.log("Left behind (a session cannot delete; remove with the owner's credentials):");
    for (const key of result.leftBehind) {
      const inside = key.startsWith(k.folder) || key.startsWith(k.presetFolder);
      const stray = inside ? "" : "  <-- OUTSIDE the prefix: the policy allowed it";
      console.log(`  s3://${args.bucket}/${key}${stray}`);
    }
  }
  for (const key of result.possiblyLeftBehind) {
    console.log(`Possibly left behind (the write got no answer): s3://${args.bucket}/${key}`);
  }
  if (!result.complete) console.log("Incomplete: a probe got no answer; run it again.");
  return result.complete ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
