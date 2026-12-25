#!/usr/bin/env bun
/**
 * The promotion's canary (#3322, ADR 0194): the owner's check, on the dev bucket, that Amazon S3 does what
 * the promotion takes from its documentation, which only a stand-in answers otherwise. It runs the Worker's
 * own copying (`backend/src/services/promotion-copy.ts`) over a handful of objects it makes itself, then moves
 * a git-annex remote and gets a file from a fresh clone and from one made before the move.
 *
 * It prints one line per check, `ok` or `UNEXPECTED` with what came back, and never a credential, a header or
 * anything a subprocess printed.
 *
 * Fences. It never touches production's bucket. It works on one `xx` sandbox id from `xx090001` to
 * `xx099899`, and refuses one that has any object at either of its places. IT LOCKS WHAT IT COPIES, as the
 * promotion does, for a hundred years: removing that takes an administrator's credentials and the bypass of a
 * governance lock, which the runbook spells out (`.context/sts-policy-canary-runbook.md`, section 8). No agent
 * runs this against a real bucket.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AwsClient } from "aws4fetch";
import {
  COPY_LIMITS,
  type CopyCursor,
  type CopyLimits,
  CopyRun,
  FIRST_CURSOR,
  type MultipartCopy,
  type MultipartLedger,
  PromotionStop,
  copyStagedFiles,
  promoteMarker,
} from "../backend/src/services/promotion-copy.js";
import {
  type CopiedPart,
  type S3Io,
  completeMultipartCopy,
  copyObject,
  copyPart,
  createMultipartCopy,
  headObject,
  hideObject,
  listObjectsAfter,
} from "../backend/src/services/s3-object-copy.js";
import { type PresignedUrlOptions, isArchivalLock } from "../backend/src/services/s3.js";
import { moveRecordedRemote, remoteLogFields } from "../shared/annex-remote-log.js";
import {
  annexMarkerKey,
  objectsPrefix,
  objectsWirePrefix,
  promotionRoots,
  qaPrefix,
  versionKey,
} from "../shared/storage-location.js";
import { configureS3RemoteArgs } from "../src/lib/git-annex/s3-remote.js";
import { PRODUCTION_BUCKET, bucketBaseUrl, testEndpointProblem } from "./sts-policy-canary.js";

const REMOTE = "nemar-s3";
const MIB = 1024 ** 2;
/** One part over the smallest S3 takes, so an object just over 10 MiB has three. */
const LIMITS: CopyLimits = {
  ...COPY_LIMITS,
  singleCopyMaxBytes: 6 * MIB,
  partBytes: 5 * MIB,
  // Every call does one thing, so the run is stopped and continued at every point it can be.
  requests: 1,
  inFlight: 1,
};

export interface PromotionCanaryArgs {
  bucket: string;
  region: string;
  dataset: string;
  /** Also time one copy of an object of about this many GiB (at most 4.8), made at S3 itself. */
  largeGib?: number;
}

/** Why the arguments are refused, or null when they are acceptable. */
export function promotionCanaryProblem(args: PromotionCanaryArgs): string | null {
  const id = /^xx(\d{6})$/.exec(args.dataset)?.[1];
  if (id === undefined || Number(id) < 90_001 || Number(id) > 99_899) {
    return "--dataset must be an xx id from xx090001 to xx099899";
  }
  if (args.bucket === PRODUCTION_BUCKET) {
    return `--bucket ${PRODUCTION_BUCKET} is production's bucket, where the canary never runs`;
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(args.bucket))
    return "--bucket is not a bucket name";
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(args.region)) return "--region is not a region name";
  const large = args.largeGib;
  if (large !== undefined && !(large > 0 && large <= 4.8))
    return "--large-gib is not a number up to 4.8";
  return null;
}

/** What the canary does, in words: what a dry run prints. */
export const CANARY_CHECKS = [
  "both places of the dataset are empty",
  "a full promotion, cut off after every request and continued, with the continuation lost once",
  "a SHA256E file: its copy carries the SHA-256 in its key, and our lock",
  "an MD5E file: its copy's ETag is the MD5 in its key, and it carries our lock",
  "a WORM file sent with no checksum: S3 gave it a CRC64NVME, and its copy the same",
  "a SHA256E file copied in three parts: the whole copy's CRC64NVME is the source's",
  "a version file: content type and metadata came along, and it carries no lock",
  "the staged files are all still there",
  "a file whose bytes are not its key's: refused, taken back, never locked",
  "a WORM file sent with a CRC32 only: refused before it is copied",
  "a source that changed since it was listed: the copy is refused",
  "a copy, a copy in parts and a delete take only the object they were told is there",
  "git-annex: a clone from before the move and a fresh one get the file from the new place, with no credentials",
] as const;

function memoryLedger(): MultipartLedger {
  let kept: MultipartCopy | null = null;
  return {
    load: async () => structuredClone(kept),
    save: async (copy) => {
      kept = structuredClone(copy);
    },
  };
}

/** Remove a scratch tree; git-annex leaves its objects read-only. Never follows a link. */
function removeTree(dir: string): void {
  const loosen = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      chmodSync(full, 0o755);
      loosen(full);
    }
  };
  loosen(dir);
  rmSync(dir, { recursive: true, force: true });
}

export async function runPromotionCanary(
  args: PromotionCanaryArgs,
  opts: {
    credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
    testEndpoint?: string;
    out: (line: string) => void;
  },
): Promise<{ ok: boolean }> {
  const { credentials, testEndpoint, out } = opts;
  const { source, destination } = promotionRoots(args.dataset);
  const base = bucketBaseUrl(args.bucket, args.region, testEndpoint);
  const options: PresignedUrlOptions = {
    bucket: args.bucket,
    region: args.region,
    ...credentials,
    ...(testEndpoint ? { endpointUrl: base } : {}),
  };
  const io: S3Io = { options, onRequest: () => {} };
  const client = new AwsClient({ ...credentials, region: args.region, service: "s3", retries: 0 });
  let good = true;
  const check = (n: number, wrong: string | null) => {
    if (wrong !== null) good = false;
    out(
      `${String(n + 1).padStart(2)}. ${CANARY_CHECKS[n]}: ${wrong === null ? "ok" : `UNEXPECTED, ${wrong}`}`,
    );
  };
  const put = async (key: string, data: Uint8Array, headers: Record<string, string> = {}) => {
    const url = `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
    const signed = await client.sign(url, { method: "PUT", body: data, headers });
    const answer = await fetch(signed);
    await answer.body?.cancel();
    if (!answer.ok)
      throw new Error(`the canary could not store its own object: HTTP ${answer.status}`);
  };
  /** Take an object of the canary's own out of sight. */
  const hide = async (key: string) => {
    const facts = await headObject(io, key);
    if (facts) await hideObject(io, key, facts.etag);
  };
  const hash = (algorithm: string, data: Uint8Array) =>
    createHash(algorithm).update(data).digest("hex");
  const text = (value: string) => new TextEncoder().encode(value);
  const run = (limits: CopyLimits, ledger = memoryLedger()) =>
    new CopyRun(options, source, destination, ledger, limits, async () => true);
  /** The promotion of whatever is staged now; its stop, or null. */
  const promote = async (): Promise<{ stop: PromotionStop | null; calls: number }> => {
    const ledger = memoryLedger();
    let cursor: CopyCursor = FIRST_CURSOR;
    try {
      await promoteMarker(run(LIMITS, ledger));
      for (let calls = 1; ; calls++) {
        const step = await copyStagedFiles(run(LIMITS, ledger), cursor);
        if (step.done) return { stop: null, calls };
        // The fourth continuation is lost, as when a client dies between two calls.
        cursor = calls === 4 ? FIRST_CURSOR : step.cursor;
      }
    } catch (err) {
      if (err instanceof PromotionStop) return { stop: err, calls: 0 };
      throw err;
    }
  };

  for (const root of [source, destination]) {
    if ((await listObjectsAfter(io, root, null, 1)).objects.length > 0) {
      check(0, `there are objects under ${root}; choose another id, or clean up first`);
      return { ok: false };
    }
  }
  check(0, null);

  // ---- the files ----
  const stamp = `promotion-canary ${args.dataset} ${new Date().toISOString()}`;
  const bytes = {
    sha: text(`${stamp} sha`),
    md5: text(`${stamp} md5`),
    worm: text(`${stamp} worm`),
    big: new Uint8Array(11 * MIB).map((_, i) => (i * 31 + (i >> 12)) & 0xff),
  };
  const names = {
    sha: `SHA256E-s${bytes.sha.length}--${hash("sha256", bytes.sha)}.txt`,
    md5: `MD5E-s${bytes.md5.length}--${hash("md5", bytes.md5)}.txt`,
    worm: `WORM-s${bytes.worm.length}-m1--canary.txt`,
    big: `SHA256E-s${bytes.big.length}--${hash("sha256", bytes.big)}.bin`,
  };
  const staged = (name: string) => `${objectsPrefix(source)}${name}`;
  const moved = (name: string) => `${objectsPrefix(destination)}${name}`;

  const scratch = mkdtempSync(join(tmpdir(), "nemar-promotion-canary-"));
  try {
    // git-annex sets the staged place up first, because it makes the marker.
    const home = join(scratch, "home");
    mkdirSync(home);
    const sh = async (cwd: string, signedIn: boolean, ...cmd: string[]) => {
      const proc = Bun.spawn({
        cmd,
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "canary",
          GIT_AUTHOR_EMAIL: "canary@nemar.test",
          GIT_COMMITTER_NAME: "canary",
          GIT_COMMITTER_EMAIL: "canary@nemar.test",
          ...(testEndpoint
            ? {
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: "annex.security.allowed-ip-addresses",
                GIT_CONFIG_VALUE_0: "127.0.0.1",
              }
            : {}),
          ...(signedIn
            ? {
                AWS_ACCESS_KEY_ID: credentials.accessKeyId,
                AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
                ...(credentials.sessionToken
                  ? { AWS_SESSION_TOKEN: credentials.sessionToken }
                  : {}),
              }
            : {}),
        },
      });
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { ok: exitCode === 0, stdout: stdout.trim() };
    };
    const must = async (cwd: string, signedIn: boolean, ...cmd: string[]) => {
      const r = await sh(cwd, signedIn, ...cmd);
      if (!r.ok) throw new Error(`the canary's own \`${cmd.slice(0, 3).join(" ")}\` failed`);
      return r.stdout;
    };
    const origin = join(scratch, "origin.git");
    const deposit = join(scratch, "deposit");
    mkdirSync(deposit);
    await must(scratch, false, "git", "init", "-q", "--bare", "-b", "main", origin);
    await must(deposit, false, "git", "init", "-q", "-b", "main");
    await must(deposit, false, "git", "annex", "init", "-q", "deposit");
    await must(
      deposit,
      true,
      ...["git", "annex", "initremote", REMOTE],
      ...configureS3RemoteArgs({
        name: REMOTE,
        bucket: args.bucket,
        prefix: objectsWirePrefix(source),
        region: args.region,
        publicUrl: base,
        ...(testEndpoint ? { testEndpoint } : {}),
      }),
    );
    writeFileSync(join(deposit, "canary.txt"), `${stamp} annexed\n`);
    await must(deposit, false, "git", "annex", "add", "-q", "canary.txt");
    await must(deposit, false, "git", "commit", "-qm", "canary");
    await must(deposit, true, "git", "annex", "copy", "-q", "--fast", "--to", REMOTE, "canary.txt");
    await must(deposit, false, "git", "remote", "add", "origin", origin);
    await must(deposit, false, "git", "push", "-q", "origin", "main", "git-annex");
    // A clone from before the move that has used the staged place, so git-annex has verified it.
    const old = join(scratch, "old");
    await must(scratch, false, "git", "clone", "-q", origin, old);
    await must(old, false, "git", "annex", "init", "-q", "old");
    await must(old, true, "git", "annex", "enableremote", REMOTE);
    // Only a git-annex that has the gate knows the command; on another there is nothing to accept.
    const accept = async (repo: string) => {
      const asked = Bun.spawnSync(["git", "annex", "verifyremote", REMOTE], { cwd: repo });
      const nonce = /--safe (\d+)/.exec(`${asked.stdout}${asked.stderr}`)?.[1];
      if (nonce) await must(repo, false, "git", "annex", "verifyremote", REMOTE, "--safe", nonce);
    };
    await accept(old);
    await must(old, true, "git", "annex", "get", "-q", "canary.txt");
    await must(old, false, "git", "annex", "drop", "-q", "--force", "canary.txt");

    for (const name of ["sha", "md5", "worm", "big"] as const)
      await put(staged(names[name]), bytes[name]);
    await put(versionKey(source, "v1.0.0.json"), text("{}"), {
      "content-type": "application/json",
      "x-amz-meta-canary": "kept",
    });

    // ---- the promotion ----
    const whole = await promote();
    check(1, whole.stop ? `it stopped: ${whole.stop.reason}` : null);
    if (!whole.stop) out(`    (${whole.calls} calls)`);
    const settled = async (
      name: string,
      matches: (
        s: NonNullable<Awaited<ReturnType<typeof headObject>>>,
        c: typeof s,
      ) => string | null,
    ) => {
      const [from, to] = [await headObject(io, staged(name)), await headObject(io, moved(name))];
      if (!from) return "the staged file is gone";
      if (!to) return "there is no copy";
      if (!isArchivalLock(to.lockMode, to.lockUntil))
        return `the copy is not locked (${to.lockMode ?? "no mode"})`;
      if (isArchivalLock(from.lockMode, from.lockUntil)) return "the staged file was locked";
      return matches(from, to);
    };
    const base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
    const sameCrc = (from: { crc64nvme: string | null }, to: { crc64nvme: string | null }) =>
      from.crc64nvme !== null && from.crc64nvme === to.crc64nvme
        ? null
        : `CRC64NVME is ${from.crc64nvme ?? "absent"} at the source and ${to.crc64nvme ?? "absent"} at the copy`;
    check(
      2,
      await settled(names.sha, (_, to) =>
        to.sha256 === base64(hash("sha256", bytes.sha))
          ? null
          : `the copy's SHA-256 is ${to.sha256 ?? "absent"}`,
      ),
    );
    check(
      3,
      await settled(names.md5, (_, to) =>
        to.etag === `"${hash("md5", bytes.md5)}"` ? null : `the copy's ETag is ${to.etag}`,
      ),
    );
    check(4, await settled(names.worm, sameCrc));
    check(5, await settled(names.big, sameCrc));
    const version = await headObject(io, versionKey(destination, "v1.0.0.json"));
    const described = new Headers(version?.describing);
    check(
      6,
      !version
        ? "there is no copy"
        : described.get("content-type") !== "application/json" ||
            described.get("x-amz-meta-canary") !== "kept"
          ? "its content type or metadata did not come along"
          : version.lockMode !== null
            ? "it is locked"
            : null,
    );
    const left = (await listObjectsAfter(io, source, null)).objects.length;
    check(7, left === 7 ? null : `${left} objects are there, not 7`);

    // ---- what has to be refused ----
    const wrong = `SHA256E-s5--${"0".repeat(64)}.txt`;
    await put(staged(wrong), text("wrong"));
    const refused = await promote();
    const kept = await headObject(io, moved(wrong));
    check(
      8,
      refused.stop?.key !== staged(wrong) || refused.stop.retry
        ? `it was not refused (${refused.stop?.reason ?? "the promotion went through"})`
        : kept !== null
          ? "the bad copy is still there"
          : null,
    );
    await hide(staged(wrong));

    const old32 = "WORM-s5-m1--crc32.txt";
    await put(staged(old32), text("crc32"), {
      "x-amz-checksum-crc32": Buffer.from(
        Bun.hash.crc32("crc32").toString(16).padStart(8, "0"),
        "hex",
      ).toString("base64"),
    });
    const unchecked = await promote();
    check(
      9,
      unchecked.stop?.key === staged(old32) &&
        !unchecked.stop.retry &&
        (await headObject(io, moved(old32))) === null
        ? null
        : `it was not refused (${unchecked.stop?.reason ?? "the promotion went through"})`,
    );
    await hide(staged(old32));

    const changed = await copyObject(
      io,
      { key: staged(names.sha), etag: `"${"0".repeat(32)}"` },
      `${qaPrefix(destination)}never`,
      "CRC64NVME",
    ).then(
      () => "the copy was made",
      (err) => (err?.kind === "source" ? null : `it failed otherwise: ${err?.message}`),
    );
    check(10, changed);

    // The public one here stands for one that somebody else wrote since it was listed.
    const theirs = `${qaPrefix(destination)}theirs`;
    await put(theirs, text("theirs"));
    const other = `"${"0".repeat(32)}"`;
    const small = await headObject(io, staged(names.md5));
    const big = await headObject(io, staged(names.big));
    if (!small || !big) throw new Error("a staged file is gone");
    const wentThrough: string[] = [];
    for (const replaces of [null, other]) {
      const how = replaces === null ? "none expected" : "another expected";
      const copies: Array<[string, () => Promise<unknown>]> = [
        [
          "a copy",
          () =>
            copyObject(
              io,
              { key: staged(names.md5), etag: small.etag },
              theirs,
              "CRC64NVME",
              replaces,
            ),
        ],
        [
          "a copy in parts",
          async () => {
            const upload = await createMultipartCopy(io, theirs, {});
            const part = { number: 1, first: 0, last: big.size - 1 };
            const from = { key: staged(names.big), etag: big.etag };
            const parts = [await copyPart(io, from, theirs, upload, part)];
            await completeMultipartCopy(io, theirs, upload, parts, big.size, replaces);
          },
        ],
      ];
      for (const [what, copy] of copies) {
        const answer = await copy().then(
          () => "went through",
          (err) => (err?.kind === "source" ? null : `failed otherwise (${err?.message})`),
        );
        if (answer !== null) wentThrough.push(`${what} with ${how} ${answer}`);
      }
    }
    await hideObject(io, theirs, other);
    if ((await headObject(io, theirs))?.size !== 6)
      wentThrough.push("the object is not theirs now");
    check(11, wentThrough.length === 0 ? null : wentThrough.join("; "));

    // ---- git-annex takes the move ----
    const mover = join(scratch, "mover");
    await must(scratch, false, "git", "clone", "-q", "-b", "git-annex", origin, mover);
    const uuid = await must(deposit, false, "git", "config", `remote.${REMOTE}.annex-uuid`);
    const log = readFileSync(join(mover, "remote.log"), "utf8");
    // git-annex dates a line a second after the one before it when the clock is not later, so the old clone's
    // own, from when it was enabled, can be ahead of the clock here. The move of a real dataset comes later.
    const oldLog = await must(old, false, "git", "show", "git-annex:remote.log");
    const oldDate = Number.parseFloat(remoteLogFields(oldLog, uuid)?.get("timestamp") ?? "0");
    const now = Math.max(Math.floor(Date.now() / 1000), Math.floor(oldDate) + 1);
    const move = moveRecordedRemote(log, REMOTE, uuid, destination, now);
    if (move.kind !== "moved")
      throw new Error("the canary's own git-annex branch could not be moved");
    writeFileSync(join(mover, "remote.log"), move.log);
    await must(mover, false, "git", "commit", "-qam", "moved");
    await must(mover, false, "git", "push", "-q", "origin", "git-annex");
    const fresh = join(scratch, "fresh");
    await must(scratch, false, "git", "clone", "-q", origin, fresh);
    await must(fresh, false, "git", "annex", "init", "-q", "fresh");
    await must(old, false, "git", "fetch", "-q", "origin", "git-annex");
    await must(old, false, "git", "annex", "merge", "-q");
    const failed: string[] = [];
    for (const [who, repo] of [
      ["the fresh clone", fresh],
      ["the old clone", old],
    ] as const) {
      await accept(repo);
      const got = await sh(repo, false, "git", "annex", "get", "-q", "canary.txt");
      if (!got.ok || readFileSync(join(repo, "canary.txt"), "utf8") !== `${stamp} annexed\n`)
        failed.push(who);
    }
    check(12, failed.length === 0 ? null : `${failed.join(" and ")} did not get it`);

    // ---- how long one request may take ----
    if (args.largeGib !== undefined) {
      const from = staged(names.big);
      const facts = await headObject(io, from);
      if (!facts) throw new Error("the staged file is gone");
      const key = `${qaPrefix(source)}large.bin`;
      const count = Math.ceil((args.largeGib * 1024 * MIB) / bytes.big.length);
      const upload = await createMultipartCopy(io, key, {});
      const parts: CopiedPart[] = [];
      for (let next = 0; next < count; next += 6) {
        const wave = Array.from({ length: Math.min(6, count - next) }, (_, i) => next + i + 1);
        parts.push(
          ...(await Promise.all(
            wave.map((number) =>
              copyPart(io, { key: from, etag: facts.etag }, key, upload, {
                number,
                first: 0,
                last: bytes.big.length - 1,
              }),
            ),
          )),
        );
      }
      await completeMultipartCopy(io, key, upload, parts, count * bytes.big.length);
      const large = await headObject(io, key);
      if (!large) throw new Error("the large object is not there");
      const began = Date.now();
      await copyObject(
        io,
        { key, etag: large.etag },
        `${qaPrefix(destination)}large.bin`,
        "CRC64NVME",
      );
      out(
        `    one copy of ${(large.size / 1024 ** 3).toFixed(2)} GiB took ${((Date.now() - began) / 1000).toFixed(1)} s`,
      );
    }
  } finally {
    removeTree(scratch);
    out(`Left behind, some of it locked: everything under ${source} and ${destination}.`);
    out(`The marker is at ${annexMarkerKey(source)}.`);
  }
  return { ok: good };
}

const HELP = `Usage: bun run scripts/promotion-canary.ts --bucket <dev bucket> --dataset <xx id>
  [--region us-east-2] [--large-gib <up to 4.8>] [--execute]

Checks on the dev bucket that S3 does what a promotion needs (#3322). Without --execute it prints
what it would do and sends nothing. Credentials: the dev Worker's own user, in AWS_ACCESS_KEY_ID and
AWS_SECRET_ACCESS_KEY. Runbook: .context/sts-policy-canary-runbook.md, section 8.`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      bucket: { type: "string" },
      dataset: { type: "string" },
      region: { type: "string", default: "us-east-2" },
      "large-gib": { type: "string" },
      execute: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const args: PromotionCanaryArgs = {
    bucket: values.bucket ?? "",
    dataset: values.dataset ?? "",
    region: values.region as string,
    ...(values["large-gib"] === undefined ? {} : { largeGib: Number(values["large-gib"]) }),
  };
  const testEndpoint = process.env.NEMAR_TEST_S3_ENDPOINT;
  const problem =
    promotionCanaryProblem(args) ?? (testEndpoint ? testEndpointProblem(testEndpoint) : null);
  if (problem) {
    console.error(problem);
    return 2;
  }
  console.log(`Promotion canary: bucket ${args.bucket}, dataset ${args.dataset}.`);
  if (!values.execute) {
    console.log("Dry run: nothing is sent. With --execute:");
    CANARY_CHECKS.forEach((words, i) => console.log(`${String(i + 1).padStart(2)}. ${words}`));
    return 0;
  }
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    console.error("AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY is not set.");
    return 2;
  }
  try {
    const { ok } = await runPromotionCanary(args, {
      credentials: { accessKeyId, secretAccessKey, sessionToken: process.env.AWS_SESSION_TOKEN },
      ...(testEndpoint ? { testEndpoint } : {}),
      out: (line) => console.log(line),
    });
    console.log(
      ok ? "Every check passed." : "At least one answer was not what the promotion needs.",
    );
    return ok ? 0 : 1;
  } catch (err) {
    console.error(`Stopped: ${err instanceof Error ? err.message : "an error"}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
