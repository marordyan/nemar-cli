/**
 * The promotion of a staged dataset inside its approval (ADR 0194, #3322), driven through the routes: the
 * admin router with its real authentication, bun:sqlite with every migration, and real bytes at a local S3
 * that keeps versions, locks and checksums as Amazon documents them (`test/scrub/helpers/s3-standin.ts`).
 * GitHub is a local server over a real bare repository, so what is recorded on the git-annex branch is a
 * commit. `test/promotion-cli.test.ts` has the same with the real CLI and a real git-annex.
 *
 * The copies are made small by the promotion's test limits: an object over 6 MiB goes in parts of 5 MiB.
 *
 * CI TIER: unit-pure. Offline: a request to any other host answers 503 here, and is a failure.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { annexMarkerKey, promotionRoots } from "../../shared/storage-location.js";
import { type GithubGitStandin, githubOver } from "../../test/helpers/github-git-standin";
import { type S3Standin, startS3Standin } from "../../test/scrub/helpers/s3-standin";
import worker from "../src/index";
import {
  type BucketPolicy,
  MAX_BUCKET_POLICY_BYTES,
  buildPublicAccessPolicy,
  isDerivativesPrivate,
  policyByteSize,
} from "../src/services/bucket-policy";
import { checkLatePromotions, runPromotionLateCheck } from "../src/services/promotion";
import { FIRST_CURSOR } from "../src/services/promotion-copy";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { mainRefAnswer, markDatasetScreensClean } from "./helpers/identifier-screen";

const ID = "nm098765";
const BUCKET = "nemar";
const ADMIN_KEY = "promotion-admin-key-0123456789abcdef0123456789abcdef";
const ADMIN_MAIL = "promotion-admin@example.org";
const UUID = "11111111-2222-4333-8444-555555555555";
const { source: FROM, destination: TO } = promotionRoots(ID);
const MIB = 1024 ** 2;

let db: Database;
let s3: S3Standin;
let github: Server;
let origins: string;
let git: GithubGitStandin;
let limits: Record<string, number>;
let background: Promise<unknown>[];
let strangers: string[];
let dispatched: number;
/** GitHub answers 500 about the git-annex branch. */
let annexBranchAway: boolean;
const realFetch = globalThis.fetch;
const realError = console.error;

const text = (value: string) => new TextEncoder().encode(value);
const hash = (algorithm: string, data: Uint8Array) =>
  createHash(algorithm).update(data).digest("hex");

const sha256Key = (data: Uint8Array, ext = ".edf") =>
  `SHA256E-s${data.length}--${hash("sha256", data)}${ext}`;
const md5Key = (data: Uint8Array, ext = ".edf") =>
  `MD5E-s${data.length}--${hash("md5", data)}${ext}`;

function sh(cwd: string, ...cmd: string[]): string {
  const r = Bun.spawnSync(cmd, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: origins,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.org",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.org",
    },
  });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

/** What git-annex records for the remote, at the staged place. */
const remoteLine = (extra = "") =>
  `${UUID} autoenable=true bucket=${BUCKET} datacenter=us-east-2 encryption=none fileprefix=${FROM}objects/ name=nemar-s3 ${extra}signature=v4 type=S3 timestamp=1790000000.5s\n`;

/** Origin, with a git-annex branch that holds `log` as its remote.log (none when null). */
function origin(log: string | null): void {
  const bare = join(origins, `${ID}.git`);
  rmSync(bare, { recursive: true, force: true });
  sh(origins, "git", "init", "-q", "--bare", "-b", "main", bare);
  // An empty `main`: without one every publication step that asks for it retries for seconds.
  const tree = sh(bare, "git", "hash-object", "-w", "-t", "tree", "/dev/null");
  sh(bare, "git", "update-ref", "refs/heads/main", sh(bare, "git", "commit-tree", tree, "-m", "x"));
  if (log === null) return;
  const work = join(origins, `work-${crypto.randomUUID()}`);
  sh(origins, "git", "init", "-q", "-b", "git-annex", work);
  Bun.spawnSync(["sh", "-c", 'cat > "$0"', join(work, "remote.log")], {
    stdin: text(log),
  });
  sh(work, "git", "add", "-A");
  sh(work, "git", "commit", "-qm", "update");
  sh(work, "git", "push", "-q", bare, "git-annex");
}
const recordedLog = () => sh(join(origins, `${ID}.git`), "git", "show", "git-annex:remote.log");

beforeEach(async () => {
  origins = mkdtempSync(join(tmpdir(), "nemar-promotion-"));
  mkdirSync(join(origins, "none"));
  db = freshDb();
  s3 = startS3Standin({ region: "us-east-2", modelChecksums: true });
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
  git = githubOver(origins);
  background = [];
  strangers = [];
  dispatched = 0;
  annexBranchAway = false;
  limits = { singleCopyMaxBytes: 6 * MIB, partBytes: 5 * MIB };
  github = Bun.serve({
    port: 0,
    async fetch(req) {
      if (annexBranchAway && new URL(req.url).pathname.includes("git-annex")) {
        return Response.json({ message: "stand-in" }, { status: 500 });
      }
      const known = mainRefAnswer(req) ?? (await git.answer(req));
      if (known) return known;
      const path = new URL(req.url).pathname;
      if (path === `/repos/nemarDatasets/${ID}`) {
        return req.method === "DELETE"
          ? new Response(null, { status: 204 })
          : Response.json({ private: true });
      }
      if (path.endsWith("/dispatches")) {
        dispatched += 1;
        return new Response(null, { status: 204 });
      }
      return Response.json({ message: "stand-in" }, { status: 400 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    strangers.push(url.hostname);
    return new Response("stand-in", { status: 503 });
  }) as typeof fetch;
  console.error = () => {};

  const { id } = db
    .query<{ id: number }, [string]>(
      `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, given_name, family_name)
       VALUES ('promo', ?, 'x', 'promo-gh', 'approved', 'admin', 1, 'Pro', 'Motion') RETURNING id`,
    )
    .get(ADMIN_MAIL) as { id: number };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, storage_location, license_tier,
       archive_status, archive_size, archive_retry_count)
     VALUES (?, 'Promoted', ?, ?, 'private', 'prepublish', 'permissive', 'ready', 5, 2)`,
  ).run(ID, id, `nemarDatasets/${ID}`);
  db.query(
    `INSERT INTO publication_requests (dataset_id, status, requested_by, requested_at, steps_completed)
     VALUES (?, 'requested', ?, datetime('now'), '[]')`,
  ).run(ID, id);
  markDatasetScreensClean(db, ID);
  origin(remoteLine());
  stage(annexMarkerKey(FROM), text(UUID));
});

afterEach(async () => {
  await Promise.all(background);
  globalThis.fetch = realFetch;
  console.error = realError;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop(true);
  s3.stop();
  db.close(false);
  rmSync(origins, { recursive: true, force: true });
  // Only the last steps of a run ask others (EZID), and no test here gets that far.
  expect(strangers).toEqual([]);
});

function env(extra: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: `${s3.url}/${BUCKET}`,
    GITHUB_ADMIN_PAT: "standin",
    PROMOTION_TEST_LIMITS: JSON.stringify(limits),
    NEMAR_WEBHOOK_TOKEN: "standin-webhook-token",
    DEV_ADMIN_NOTIFICATIONS: "1",
    DEV_EMAIL_ALLOWLIST: ADMIN_MAIL,
    EMAIL: CAPTURE_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    ...extra,
  } as Bindings;
}

/** An object as an uploader left it. */
const stage = (key: string, data: Uint8Array, opts?: Parameters<S3Standin["putObject"]>[3]) =>
  s3.putObject(BUCKET, key, data, opts);
const stageData = (data: Uint8Array, key = sha256Key(data)): string => {
  stage(`${FROM}objects/${key}`, data);
  return key;
};

const at = (key: string) => s3.current(BUCKET, key);
const bytesAt = (key: string) => {
  const found = at(key);
  return found ? new TextDecoder().decode(found.data) : null;
};
const locked = (key: string) => {
  const lock = at(key)?.lock;
  return lock?.mode === "GOVERNANCE" && lock.until.getFullYear() > new Date().getFullYear() + 90;
};
const row = () =>
  db
    .query<Record<string, unknown>, [string]>(
      "SELECT storage_location, visibility, archive_status, archive_size, archive_retry_count FROM datasets WHERE dataset_id = ?",
    )
    .get(ID) as Record<string, unknown>;
const request = () =>
  db
    .query<Record<string, unknown>, [string]>(
      "SELECT status, current_step, last_error, steps_completed FROM publication_requests WHERE dataset_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(ID) as Record<string, string | null>;
const record = () =>
  db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM dataset_promotions WHERE dataset_id = ?",
    )
    .get(ID) as Record<string, string | null>;

interface Answer {
  status: number;
  body: Record<string, unknown> & {
    error?: string;
    code?: string;
    step?: string;
    hasMore?: boolean;
    s3_promote_continuation_token?: string;
    promotion?: { phase?: string; key?: string };
  };
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  opts: { headers?: Record<string, string>; env?: Partial<Bindings> } = {},
): Promise<Answer> {
  const response = await worker.fetch(
    new Request(`https://api.nemar.org${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        "Content-Type": "application/json",
        "X-CLI-Version": "0.10.80",
        ...opts.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env(opts.env),
    {
      waitUntil: (p: Promise<unknown>) => background.push(p.catch(() => {})),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
  );
  return { status: response.status, body: (await response.json()) as Answer["body"] };
}

const approve = (body: Record<string, unknown> = {}, headers?: Record<string, string>) =>
  call(
    "POST",
    `/admin/publish/${ID}/approve`,
    { resume: true, skip_ci_check: true, ...body },
    { headers },
  );

/** Approve until the promotion is over, as the CLI does; how many calls it took. */
async function approveThrough(max = 50): Promise<{ last: Answer; calls: number }> {
  let token: string | undefined;
  for (let calls = 1; calls <= max; calls++) {
    const last = await approve({ s3_promote_continuation_token: token });
    if (!last.body.hasMore) return { last, calls };
    token = last.body.s3_promote_continuation_token;
    expect(typeof token).toBe("string");
  }
  throw new Error("the promotion did not end");
}

/** Approve until `there` says so of an answer that is not the last: the first calls only check the files. */
async function approveUntil(there: (answer: Answer) => boolean): Promise<Answer> {
  let token: string | undefined;
  for (let calls = 1; calls <= 50; calls++) {
    const answer = await approve({ s3_promote_continuation_token: token });
    expect(answer.body.hasMore, JSON.stringify(answer.body)).toBe(true);
    if (there(answer)) return answer;
    token = answer.body.s3_promote_continuation_token;
  }
  throw new Error("it never was");
}

/** The run went past the promotion, and stopped at the first step the stand-in GitHub does not know. */
function expectPromoted(answer: Answer): void {
  expect(answer.body.step, JSON.stringify(answer.body)).toBe("tag_protect");
  expect(row()).toMatchObject({ storage_location: "public", visibility: "public" });
  expect(JSON.parse(request().steps_completed as string)).toEqual([
    "ci_check",
    "enrichment_check",
    "s3_promote",
    "s3_public_read",
    "repo_public",
  ]);
}

/** What the publication has to leave true of every object, whatever went wrong on the way. */
function expectAllCopied(): void {
  const staged = s3.keys(BUCKET, FROM).filter((k) => at(k) && !k.startsWith(`${FROM}archives/`));
  expect(staged.length).toBeGreaterThan(1);
  for (const key of staged) {
    const to = `${TO}${key.slice(FROM.length)}`;
    expect(at(to) && hash("md5", (at(to) as { data: Uint8Array }).data), to).toBe(
      hash("md5", (at(key) as { data: Uint8Array }).data),
    );
    // Locked by the promotion: every data file, and only those.
    expect(locked(to), to).toBe(to.startsWith(`${TO}objects/`) && to !== annexMarkerKey(TO));
    expect(at(key)?.lock).toBeUndefined();
  }
  expect(s3.log.filter((e) => e.op === "DeleteObject" && e.key.startsWith("prepublish/"))).toEqual(
    [],
  );
}

/** Refused with the row, the request and the bucket as they were. */
async function refused(code: string, status = 409): Promise<Answer> {
  const answer = await approve();
  expect(answer.status, JSON.stringify(answer.body)).toBe(status);
  expect(answer.body.code).toBe(code);
  expect(row().storage_location).toBe("prepublish");
  expect(s3.opCount("CopyObject")).toBe(0);
  expect(request().current_step).toBeNull();
  expect(request().last_error).toBe(answer.body.error as string);
  return answer;
}
/** An administrator may still say no, and the depositor may send files again. */
async function expectDeniable(): Promise<void> {
  db.run("UPDATE publication_requests SET updated_at = datetime('now', '-1 hour')");
  const denied = await call("POST", `/admin/publish/${ID}/deny`, { reason: "a stated reason" });
  expect(denied.status, JSON.stringify(denied.body)).toBe(200);
  expect(row().storage_location).toBe("prepublish");
}

describe("a full promotion", () => {
  test("every folder but archives, verified, data locked, the branch and the row last", async () => {
    const edf = stageData(text("a recording"));
    const md5 = stageData(text("an older one"), md5Key(text("an older one")));
    const worm = stageData(text("no digest"), "WORM-s9-m17--notes.txt");
    const chunk = "SHA256E-s12-S10-C2--".concat("ab".repeat(32), ".edf");
    stageData(text("xy"), chunk);
    const large = new Uint8Array(12 * MIB).fill(7);
    const big = stageData(large);
    stage(`${FROM}version/v1.0.0.json`, text("{}"), {
      contentType: "application/json",
      cacheControl: "max-age=60",
      metadata: { "source-etag": "abc" },
    });
    stage(`${FROM}zarr/a store/.zattrs+x`, text("{}"));
    stage(`${FROM}nemar-derivatives/run/file.json`, text("{}"));
    stage(`${FROM}qa/report.html`, text("<p>"));
    stage(`${FROM}archives/${ID}_v1.0.0.zip`, text("zip"));
    s3.setTagged(BUCKET, `${FROM}archives/${ID}_v1.0.0.zip`);
    // A tag anywhere else must not need a permission the Worker does not have either.
    s3.setTagged(BUCKET, `${FROM}objects/${edf}`);
    const policyBefore = s3.bucketPolicy();

    const { last } = await approveThrough();
    expectPromoted(last);
    expectAllCopied();
    expect(at(`${TO}archives/${ID}_v1.0.0.zip`)).toBeUndefined();
    expect(row()).toMatchObject({
      archive_status: null,
      archive_size: null,
      archive_retry_count: 0,
    });
    // A publication writes no policy, for a license that needs no entry.
    expect(s3.bucketPolicy()).toBe(policyBefore);
    expect(s3.opCount("PutBucketPolicy")).toBe(0);

    // Each file by its rule: one request with the algorithm that answers for its key, or parts.
    const copied = (key: string) =>
      s3.calls("CopyObject").filter((c) => c.key === `${TO}objects/${key}`);
    for (const key of [edf, md5, worm, chunk]) expect(copied(key), key).toHaveLength(1);
    expect(at(`${TO}objects/${edf}`)?.sha256).toBeTruthy();
    expect(at(`${TO}objects/${md5}`)?.crc64).toBeTruthy();
    expect(copied(big)).toHaveLength(0);
    expect(
      s3
        .calls("UploadPartCopy")
        .map((c) => c.partNumber)
        .sort(),
    ).toEqual([1, 2, 3]);
    expect(at(`${TO}objects/${big}`)?.crc64).toBe(at(`${FROM}objects/${big}`)?.crc64 as string);
    expect(at(`${TO}version/v1.0.0.json`)).toMatchObject({
      contentType: "application/json",
      cacheControl: "max-age=60",
      metadata: { "source-etag": "abc" },
    });
    // The marker before any other object.
    expect(s3.calls("CopyObject")[0]?.key).toBe(annexMarkerKey(TO));
    // Every copy names the version it was listed as.
    for (const c of [...s3.calls("CopyObject"), ...s3.calls("UploadPartCopy")]) {
      expect(c.ifMatch, c.key).toMatch(/^"[0-9a-f]{32}"$/);
    }
    // Nothing it may not do on Amazon.
    expect(s3.opCount("AbortMultipartUpload") + s3.opCount("ListMultipartUploads")).toBe(0);

    const log = recordedLog().split("\n");
    expect(log).toHaveLength(2);
    expect(log[0]).toBe(remoteLine().trim());
    expect(log[1]).toContain(`fileprefix=${TO}objects/ `);
    expect(record()).toMatchObject({ stopped_at: null, multipart: null, late_checked_at: null });
    expect(record().finished_at).toBeTruthy();
    expect(
      db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dataset_promoted'").get(),
    ).toEqual({ n: 1 });
  });

  test("it goes in calls, says how far it is, and a lost continuation costs nothing but time", async () => {
    const keys = Array.from({ length: 12 }, (_, i) => stageData(text(`file ${i}`)));
    stage(`${FROM}version/v1.0.0.json`, text("{}"));
    s3.setPageSize(5);
    limits = { ...limits, requests: 8, inFlight: 2 };
    const first = await approveUntil(
      (a) =>
        a.body.s3_promote_pass === 1 && (a.body.s3_promote_done as { objects: number }).objects > 0,
    );
    expect(first.body).toMatchObject({
      step: "s3_promote",
      hasMore: true,
      s3_promote_pass: 1,
      s3_promote_total: { objects: 13, bytes: 12 * 6 + 2 + 2 },
    });
    const done = first.body.s3_promote_done as { objects: number; bytes: number };
    expect(done.objects).toBeGreaterThan(0);
    expect(done.objects).toBeLessThan(13);
    expect(row()).toMatchObject({ storage_location: "promoting", visibility: "private" });
    expect(request()).toMatchObject({ status: "approving", current_step: "s3_promote" });
    // What a call counted, it had verified and locked; a later pass is not what makes it so.
    const counted = s3.keys(BUCKET, `${TO}objects/`).filter((k) => k !== annexMarkerKey(TO));
    expect(counted).toHaveLength(done.objects);
    for (const key of counted) expect(locked(key), key).toBe(true);

    // Lost, damaged, and another promotion's: each starts the passes over and copies nothing again.
    for (const token of [undefined, "not base64 !", btoa('{"run":"other"}')]) {
      expect((await approve({ s3_promote_continuation_token: token })).body.hasMore).toBe(true);
    }
    const { last, calls } = await approveThrough();
    expect(calls).toBeGreaterThan(2);
    expectPromoted(last);
    expectAllCopied();
    for (const key of keys) {
      expect(s3.versions(BUCKET, `${TO}objects/${key}`), key).toHaveLength(1);
    }
  });

  test("a continuation cannot skip files for another promotion of the dataset", async () => {
    stageData(text("one"));
    const forged = btoa(
      JSON.stringify({ run: "guessed", cursor: { ...FIRST_CURSOR, folder: 5 }, total: null }),
    );
    expectPromoted(await approve({ s3_promote_continuation_token: forged }));
    expectAllCopied();
  });

  test("a dataset with no data file and no git-annex branch passes", async () => {
    s3.putDeleteMarker(BUCKET, annexMarkerKey(FROM));
    stage(`${FROM}version/v1.0.0.json`, text("{}"));
    stage(`${FROM}version/v1.0.0-summary.json`, text("[]"));
    origin(null);
    expectPromoted(await approve());
    expectAllCopied();
  });

  test("an anonymous release promotes as well", async () => {
    stageData(text("one"));
    db.run("UPDATE publication_requests SET anonymous = 1");
    const { last } = await approveThrough();
    // Blinding needs the enrichment the stand-in does not have; the promotion and the policy are done.
    expect(last.body.step).toBe("repo_public");
    expect(row().storage_location).toBe("public");
    expectAllCopied();
  });
});

describe("the row", () => {
  test("is promoting before the first object, and public only after the branch is", async () => {
    stageData(text("one"));
    const seen: string[] = [];
    const note = (what: string) => () => {
      const r = row();
      seen.push(`${what}: ${r.storage_location} ${r.visibility}`);
    };
    s3.beforeOp("CopyObject", note("first copy"));
    git.beforeNextRefMove(note("git-annex"));
    // The dataset never is public while it is being moved, whoever writes it.
    db.run(`CREATE TRIGGER never_public_while_promoting BEFORE UPDATE ON datasets
              WHEN NEW.visibility = 'public' AND NEW.storage_location <> 'public'
              BEGIN SELECT RAISE(ABORT, 'public while staged'); END`);
    expectPromoted(await approve());
    expect(seen).toEqual(["first copy: promoting private", "git-annex: promoting private"]);
  });

  test("says promoting: nothing is let into the source, and downloads go on", async () => {
    stageData(text("one"));
    stage(`${FROM}version/v1.0.0.json`, text('{"staged":true}'));
    s3.inject("CopyObject", { status: 403, code: "AccessDenied" });
    expect((await approve()).status).toBe(500);
    expect(row().storage_location).toBe("promoting");
    for (const [path, body] of [
      [`/datasets/${ID}/upload-credentials`, {}],
      [`/datasets/${ID}/upload-urls`, { files: ["a.edf"] }],
      [`/admin/datasets/${ID}/manifest/1.0.0`, {}],
    ] as const) {
      const answer = await call("POST", path, body);
      expect(answer.status, path).toBe(409);
      expect(answer.body, path).toMatchObject({ code: "promotion_running", dataset_id: ID });
    }
    const read = await call("GET", `/datasets/${ID}/manifest/1.0.0`);
    expect(read).toEqual({ status: 200, body: { staged: true } });
    // A denial or a withdrawal would leave files public with nobody to finish the publication.
    const denied = await call("POST", `/admin/publish/${ID}/deny`, { reason: "a stated reason" });
    expect(denied.body.error).toBe("deny_after_publishing");
    expect((await call("POST", `/datasets/${ID}/publish/withdraw`, {})).status).toBe(409);
  });

  test("two approvals at once end in one promotion", async () => {
    for (let i = 0; i < 20; i++) stageData(text(`file ${i}`));
    stageData(new Uint8Array(11 * MIB).fill(3));
    limits = { ...limits, requests: 25 };
    const [a, b] = await Promise.all([approveThrough(), approveThrough()]);
    // Both went past the promotion, and one of them may have found the later steps done.
    for (const { last } of [a, b]) expect(last.body.step).toBe("tag_protect");
    expect(row()).toMatchObject({ storage_location: "public", visibility: "public" });
    expectAllCopied();
    expect(
      db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dataset_promoted'").get(),
    ).toEqual({ n: 1 });
    expect(recordedLog().split("\n")).toHaveLength(2);
  });
});

describe("stopped, and approved again", () => {
  /** Each numbered step of the plan's order, by the first request of the next one failing. */
  const cuts: Array<[string, () => void, string]> = [
    [
      "the row was changed",
      () =>
        s3.inject("GetObject", {
          status: 403,
          code: "AccessDenied",
          key: annexMarkerKey(FROM),
          // The first read is the check before the row changes.
          after: 1,
          times: 1,
        }),
      "marker",
    ],
    [
      "the marker was copied",
      () => s3.inject("CopyObject", { status: 403, code: "AccessDenied", after: 1, times: 1 }),
      "objects",
    ],
    [
      "a copy, before it was verified",
      () =>
        s3.inject("HeadObject", {
          status: 403,
          code: "AccessDenied",
          key: `${TO}objects/${sha256Key(text("file 0"))}`,
          times: 1,
        }),
      "objects",
    ],
    [
      "a verified copy, before it was locked",
      () => s3.inject("PutObjectRetention", { status: 400, code: "InvalidRequest", times: 1 }),
      "objects",
    ],
    [
      "the data files",
      () =>
        s3.inject("CopyObject", {
          status: 403,
          code: "AccessDenied",
          key: `${TO}version/v1.0.0.json`,
          times: 1,
        }),
      "version",
    ],
    [
      "the last pass",
      () =>
        s3.beforeOp("CopyObject", () => {
          annexBranchAway = true;
        }),
      "git-annex",
    ],
  ];
  test.each(cuts)("after %s", async (_name, cut, phase) => {
    for (let i = 0; i < 4; i++) stageData(text(`file ${i}`));
    stage(`${FROM}version/v1.0.0.json`, text("{}"));
    cut();
    const stopped = await approve();
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(500);
    expect(stopped.body).toMatchObject({ code: "promotion_stopped", promotion: { phase } });
    expect(stopped.body.error).toContain("approving again with --resume goes on from here");
    annexBranchAway = false;
    expect(row()).toMatchObject({ storage_location: "promoting", visibility: "private" });
    expect(request()).toMatchObject({ status: "approving", current_step: "s3_promote" });

    const { last } = await approveThrough();
    expectPromoted(last);
    expectAllCopied();
    expect(record()).toMatchObject({ stopped_phase: null, stopped_key: null });
  });

  test("the branch already says the new place: the row follows without a second commit", async () => {
    stageData(text("one"));
    db.run(`CREATE TRIGGER no_finish BEFORE UPDATE ON datasets WHEN NEW.storage_location = 'public'
              BEGIN SELECT RAISE(ABORT, 'D1 is away'); END`);
    const stopped = await approve();
    expect(stopped.body).toMatchObject({
      code: "promotion_stopped",
      promotion: { phase: "finish" },
    });
    const log = recordedLog();
    expect(log).toContain(`fileprefix=${TO}objects/`);
    db.run("DROP TRIGGER no_finish");
    expectPromoted(await approve());
    expect(recordedLog()).toBe(log);
  });

  test("a staged file whose bytes are not its key's: named, repaired in place, and the same approval goes on", async () => {
    const right = text("what the key promises");
    const key = stageData(text("something else, longer").slice(0, right.length), sha256Key(right));
    stageData(text("another"));
    const wrong = `${FROM}objects/${key}`;
    expect((at(wrong) as { data: Uint8Array }).data).toHaveLength(right.length);
    const stopped = await approve();
    expect(stopped.status).toBe(409);
    expect(stopped.body.promotion).toEqual({ phase: "objects", key: wrong });
    const status = await call("GET", `/datasets/${ID}/publish/status`);
    expect(status.body.promotion).toMatchObject({ state: "stopped", phase: "objects", key: wrong });
    expect(status.body.current_step).toBe("s3_promote");
    // The words that end in a public log do not name it.
    const { promotion: _named, ...rest } = stopped.body;
    for (const said of [JSON.stringify(rest), String(status.body.last_error)]) {
      expect(said).not.toContain(key);
      expect(said).not.toContain("SHA256E");
    }
    // It says that a person comes first, and not that approving again would do.
    expect(stopped.body.error).toContain("does not pass by itself");
    expect(stopped.body.error).toContain("section 9");
    expect(stopped.body.error).not.toContain("goes on from here");
    expect(at(`${TO}objects/${key}`)).toBeUndefined();
    expect((await approve()).body.promotion).toEqual({ phase: "objects", key: wrong });

    // The runbook's repair: the right bytes over the staged ones.
    stage(wrong, right);
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
    expect(bytesAt(`${TO}objects/${key}`)).toBe("what the key promises");
  });

  test("a git-annex branch that changed after the check stops it, and a repaired one goes on", async () => {
    stageData(text("one"));
    s3.beforeOp("CopyObject", () => origin(remoteLine() + remoteLine().replace("1111", "2222")));
    const stopped = await approve();
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(409);
    expect(stopped.body).toMatchObject({ promotion: { phase: "git-annex" } });
    expect(stopped.body.error).toContain("does not pass by itself");
    expect(row().storage_location).toBe("promoting");
    origin(remoteLine());
    expectPromoted(await approve());
  });
});

describe("a copy that is not right is refused", () => {
  const cases: Array<[string, () => { key: string; data: Uint8Array }]> = [
    ["a SHA256E key", () => ({ data: text("sha"), key: sha256Key(text("sha")) })],
    ["an MD5E key", () => ({ data: text("md5"), key: md5Key(text("md5")) })],
    ["a key with no digest", () => ({ data: text("worm"), key: "WORM-s4-m1--a.txt" })],
    [
      "a copy in parts",
      () => {
        const data = new Uint8Array(11 * MIB).fill(9);
        return { data, key: sha256Key(data) };
      },
    ],
  ];
  for (const how of ["bytes", "size"] as const) {
    test.each(cases)(`other ${how}: %s`, async (_name, make) => {
      const { key, data } = make();
      stageData(data, key);
      const to = `${TO}objects/${key}`;
      s3.corruptNextCopy(how, to);
      const stopped = await approve();
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(409);
      expect(stopped.body).toMatchObject({
        code: "promotion_stopped",
        promotion: { phase: "objects", key: `${FROM}objects/${key}` },
      });
      if (how === "size") {
        expect(stopped.body.error).toContain(
          `the copy has ${data.length - 1} bytes, not ${data.length}`,
        );
      }
      // Taken back, and never locked: only what was verified is.
      expect(at(to)).toBeUndefined();
      expect(s3.versions(BUCKET, to).filter((v) => v.lock)).toEqual([]);
      expect(row().storage_location).toBe("promoting");
      expectPromoted((await approveThrough()).last);
      expectAllCopied();
    });
  }

  test("a corrupted copy of another folder's file is refused too", async () => {
    stageData(text("one"));
    stage(`${FROM}version/v1.0.0.json`, text('{"a":1}'));
    s3.corruptNextCopy("bytes", `${TO}version/v1.0.0.json`);
    const stopped = await approve();
    expect(stopped.body.promotion).toEqual({ phase: "version", key: `${FROM}version/v1.0.0.json` });
    expect(at(`${TO}version/v1.0.0.json`)).toBeUndefined();
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
  });

  test("a bad copy left by a run that was cut off is not taken for a good one", async () => {
    const data = text("the real bytes");
    const key = stageData(data);
    s3.inject("CopyObject", { status: 403, code: "AccessDenied", after: 1, times: 1 });
    await approve();
    s3.putObject(BUCKET, `${TO}objects/${key}`, text("the fake bytes"));
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
  });

  test("200 with an error in the body is a failure, for each kind of copy", async () => {
    const big = new Uint8Array(11 * MIB).fill(5);
    const key = stageData(big);
    const small = stageData(text("one"));
    for (const op of ["CopyObject", "UploadPartCopy", "CompleteMultipartUpload"] as const) {
      s3.inject(op, {
        status: 200,
        inBody: true,
        code: "InternalError",
        times: 1,
        after: op === "CopyObject" ? 1 : 0,
      });
    }
    const errors: string[] = [];
    for (let i = 0; i < 3; i++) {
      const stopped = await approve();
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(500);
      errors.push(String(stopped.body.error));
    }
    expect(errors.join()).toContain("copying a part: HTTP 200 InternalError");
    expect(errors.join()).toContain("completing a multipart copy: HTTP 200 InternalError");
    expect(errors.join()).toContain("copying an object: HTTP 200 InternalError");
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
    expect([at(`${TO}objects/${key}`), at(`${TO}objects/${small}`)]).not.toContain(undefined);
  });
});

describe("a source that moves", () => {
  test("a file that changes between its listing and its copy is copied as it is now", async () => {
    stageData(text("one"));
    const manifest = `${FROM}version/v1.0.0.json`;
    stage(manifest, text("before"));
    // The marker, the data file, then this one: replaced after it was listed.
    s3.beforeOp("CopyObject", () => stage(manifest, text("after!")), 3);
    expectPromoted((await approveThrough()).last);
    expect(s3.calls("CopyObject").some((c) => c.status === 412)).toBe(true);
    expect(bytesAt(`${TO}version/v1.0.0.json`)).toBe("after!");
    expectAllCopied();
  });

  test("a file that is written again before every copy stops it, and it goes on once that ends", async () => {
    const busy = `${FROM}version/v1.0.0.json`;
    stage(busy, text("0"));
    let writing = true;
    for (let nth = 1; nth <= 40; nth++) {
      s3.beforeOp("CopyObject", () => writing && stage(busy, text(`${nth}`)), nth);
    }
    const stopped = await approve();
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(500);
    expect(stopped.body.error).toContain("keep changing");
    // Nobody has anything to repair.
    expect(stopped.body.error).toContain("goes on from here");
    writing = false;
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
  });

  test("a large file replaced between its parts starts again, and never mixes the two", async () => {
    const key = "WORM-s11534336-m1--big.bin";
    stageData(new Uint8Array(11 * MIB).fill(1), key);
    limits = { ...limits, inFlight: 1 };
    s3.beforeOp(
      "UploadPartCopy",
      () => stage(`${FROM}objects/${key}`, new Uint8Array(11 * MIB).fill(2)),
      2,
    );
    expectPromoted((await approveThrough()).last);
    const copy = at(`${TO}objects/${key}`)?.data as Uint8Array;
    expect(new Set(copy)).toEqual(new Set([2]));
    expectAllCopied();
  });

  test("a file that arrives while the others are copied is found by the next pass", async () => {
    stageData(text("one"));
    stage(`${FROM}version/v1.0.0.json`, text("{}"));
    const late = text("late");
    // Sorts before everything already listed.
    s3.beforeOp("CopyObject", () => stageData(late, `MD5E-s4--${hash("md5", late)}.edf`), 3);
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
    expect(bytesAt(`${TO}objects/MD5E-s4--${hash("md5", late)}.edf`)).toBe("late");
  });
});

describe("what is at the public root already", () => {
  const VERSION = "version/v1.0.0.json";
  const regenerated = '{"made":"by the publication"}';
  /** Another approval has ended the promotion, and its publication has made the file anew. */
  const overtaken = () => {
    db.run("UPDATE datasets SET storage_location = 'public'");
    s3.putObject(BUCKET, `${TO}${VERSION}`, text(regenerated));
  };
  beforeEach(() => {
    stage(`${FROM}${VERSION}`, text('{"staged":true}'));
  });

  test("a file made after it was listed as missing is not written over", async () => {
    // The marker, then this one.
    s3.beforeOp("CopyObject", overtaken, 2);
    const { last } = await approveThrough();
    expect(last.body.step, JSON.stringify(last.body)).not.toBe("s3_promote");
    expect(s3.calls("CopyObject").some((c) => c.status === 412)).toBe(true);
    expect(bytesAt(`${TO}${VERSION}`)).toBe(regenerated);
  });

  test("a file made after the one to replace was listed is not written over", async () => {
    // What a run that was cut off left there, then the copy that would replace it.
    s3.beforeOp("CopyObject", () => s3.putObject(BUCKET, `${TO}${VERSION}`, text("half of it")));
    s3.beforeOp("CopyObject", overtaken, 2);
    await approveThrough();
    expect(bytesAt(`${TO}${VERSION}`)).toBe(regenerated);
  });

  test("a file that differs is replaced while the promotion runs, and not once it is over", async () => {
    s3.beforeOp("CopyObject", () => s3.putObject(BUCKET, `${TO}${VERSION}`, text("half of it")));
    expectPromoted((await approveThrough()).last);
    expect(bytesAt(`${TO}${VERSION}`)).toBe('{"staged":true}');

    db.run("UPDATE datasets SET storage_location = 'promoting', visibility = 'private'");
    // Ended by another between this run's listing of the source and its question.
    s3.beforeOp("ListObjectsV2", overtaken, s3.opCount("ListObjectsV2") + 8);
    await approveThrough();
    expect(bytesAt(`${TO}${VERSION}`)).toBe(regenerated);
  });

  test("a file made between the copy and its check is neither judged nor deleted", async () => {
    // The marker's copy, then this file's; the next HEAD is the check of it.
    s3.beforeOp(
      "CopyObject",
      () => s3.beforeOp("HeadObject", overtaken, s3.opCount("HeadObject") + 1),
      2,
    );
    await approveThrough();
    expect(bytesAt(`${TO}${VERSION}`)).toBe(regenerated);
    expect(s3.opCount("DeleteObject")).toBe(0);
  });

  test("a bad copy is taken back only while it is still the one there", async () => {
    s3.corruptNextCopy("bytes", `${TO}${VERSION}`);
    s3.beforeOp("DeleteObject", () => s3.putObject(BUCKET, `${TO}${VERSION}`, text(regenerated)));
    const stopped = await approve();
    expect(stopped.body.promotion?.phase).toBe("version");
    expect(bytesAt(`${TO}${VERSION}`)).toBe(regenerated);
  });
});

describe("a copy in parts", () => {
  const data = () => new Uint8Array(21 * MIB).fill(4);

  test("cut off between parts, it goes on from the parts that are done", async () => {
    const key = stageData(data());
    limits = { ...limits, inFlight: 1, requests: 1 };
    const { last, calls } = await approveThrough();
    expect(calls).toBeGreaterThan(4);
    expectPromoted(last);
    expect(s3.opCount("CreateMultipartUpload")).toBe(1);
    expect(s3.calls("UploadPartCopy").map((c) => c.partNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(at(`${TO}objects/${key}`)?.data.length).toBe(21 * MIB);
    expectAllCopied();
  });

  test("a part that fails costs that part alone", async () => {
    stageData(data());
    limits = { ...limits, inFlight: 2 };
    s3.inject("UploadPartCopy", { status: 403, code: "SlowDown", after: 2, times: 1 });
    const stopped = await approve();
    expect(stopped.status).toBe(500);
    expectPromoted((await approveThrough()).last);
    expect(s3.opCount("CreateMultipartUpload")).toBe(1);
    expect(s3.calls("UploadPartCopy").filter((c) => c.status === 200)).toHaveLength(5);
    expectAllCopied();
  });

  test("an upload S3 no longer knows is started again", async () => {
    stageData(data());
    limits = { ...limits, inFlight: 1, requests: 1 };
    await approveUntil(() => record()?.multipart !== null && record()?.multipart !== undefined);
    expect(JSON.parse(record().multipart as string).upload_id).toBeTruthy();
    s3.forgetUploads();
    expectPromoted((await approveThrough()).last);
    expect(s3.opCount("CreateMultipartUpload")).toBe(2);
    expectAllCopied();
  });

  test("an answer lost after the last request finds the object instead of copying it again", async () => {
    const key = stageData(data());
    limits = { ...limits, inFlight: 1, requests: 1 };
    const parts = () => Object.keys(JSON.parse(record()?.multipart ?? '{"parts":{}}').parts).length;
    const four = await approveUntil(() => parts() === 4);
    const kept = record().multipart;
    await approve({ s3_promote_continuation_token: four.body.s3_promote_continuation_token });
    // As if the Worker had been cut off right after S3 assembled the object.
    db.query("UPDATE dataset_promotions SET multipart = ?").run(kept);
    const copy = at(`${TO}objects/${key}`);
    s3.clearLock(BUCKET, `${TO}objects/${key}`, copy?.versionId as string);
    expectPromoted((await approveThrough()).last);
    expect(s3.versions(BUCKET, `${TO}objects/${key}`)).toHaveLength(1);
    expectAllCopied();
  });
});

describe("before anything is changed", () => {
  test("prepublish/ open to strangers: refused, and the administrators are told", async () => {
    const open = JSON.parse(s3.bucketPolicy() as string) as BucketPolicy;
    for (const s of open.Statement) {
      if (Array.isArray(s.NotResource)) {
        s.NotResource = s.NotResource.filter((arn) => !arn.endsWith("/prepublish/*"));
      }
    }
    s3.setBucketPolicy(open);
    await withMailCapture(async (calls) => {
      await refused("prepublish_not_private");
      expect(sendsTo(calls, ADMIN_MAIL).map((m) => m.subject)).toEqual([
        "[NEMAR] ALERT: the storage of unpublished data is not private",
      ]);
    });
    await expectDeniable();
  });

  test("public storage that holds something else: refused, and the file is named", async () => {
    stageData(text("one"));
    s3.putObject(BUCKET, `${TO}objects/SHA256E-s3--other.edf`, text("abc"));
    const answer = await refused("promotion_destination_not_empty");
    expect(answer.body.promotion?.key).toBe(`${TO}objects/SHA256E-s3--other.edf`);
    expect(answer.body.error).not.toContain("SHA256E");
  });

  test("what an earlier run copied is no obstacle", async () => {
    const key = stageData(text("one"));
    s3.putObject(BUCKET, `${TO}objects/${key}`, text("one"));
    s3.putObject(BUCKET, annexMarkerKey(TO), text(UUID));
    expectPromoted(await approve());
    expectAllCopied();
  });

  test("another remote's marker at the destination: refused, and it is left there", async () => {
    stageData(text("one"));
    const theirs = UUID.replace("1", "2");
    s3.putObject(BUCKET, annexMarkerKey(TO), text(theirs));
    const answer = await refused("promotion_destination_not_empty");
    expect(answer.body.promotion?.key).toBe(annexMarkerKey(TO));
    expect(bytesAt(annexMarkerKey(TO))).toBe(theirs);
    await expectDeniable();
  });

  test("a staged file that is not as long as its key says", async () => {
    stageData(text("one"));
    const key = stageData(text("short"), sha256Key(text("the whole of it")));
    const answer = await refused("promotion_file_not_right");
    expect(answer.body.error).toContain("its key says 15");
    // A push does send it again: test/promotion-cli.test.ts.
    expect(answer.body.error).toContain("sent again first: nemar dataset push");
    expect(answer.body.error).not.toContain("administrator");
    expect(answer.body.error).not.toContain("SHA256E");
    expect(answer.body.promotion?.key).toBe(`${FROM}objects/${key}`);
    await expectDeniable();
  });

  test("a chunk is held against its own share of the file", async () => {
    stageData(text("xyz"), "SHA256E-s12-S10-C2--".concat("ab".repeat(32), ".edf"));
    expect((await refused("promotion_file_not_right")).body.error).toContain("its key says 2");
  });

  test.each([
    ["a key with no digest", () => ({ key: "WORM-s3-m1--old.txt", data: text("old") })],
    [
      "one that is copied in parts",
      () => {
        const data = new Uint8Array(7 * MIB).fill(1);
        return { key: sha256Key(data), data };
      },
    ],
  ])("a file with no checksum to compare, %s", async (_name, make) => {
    const { key, data } = make();
    stage(`${FROM}objects/${key}`, data, { noChecksum: true });
    const answer = await refused("promotion_file_not_right");
    expect(answer.body.error).toContain("no checksum");
    // It is there in full, so a push would find nothing to send.
    expect(answer.body.error).toContain("does not help");
    expect(answer.body.error).toContain("administrator has to store it again with a CRC64NVME");
    expect(answer.body.error).toContain("section 9");
    expect(answer.body.error).not.toContain("sent again first");
    expect(answer.body.promotion?.key).toBe(`${FROM}objects/${key}`);
    // With one it is taken, as is a file whose key's own digest is enough.
    stage(`${FROM}objects/${key}`, data);
    const hashed = text("older");
    stage(`${FROM}objects/${sha256Key(hashed)}`, hashed, { noChecksum: true });
    stage(`${FROM}objects/${md5Key(hashed)}`, hashed, { noChecksum: true });
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
  });

  test("a large dataset is checked in several calls, and nothing is begun before the last file is", async () => {
    for (let i = 0; i < 12; i++)
      stageData(text(`file ${i}`), `WORM-s${`file ${i}`.length}-m1--${i}`);
    // Sorts after all of them.
    const bad = "WORM-s9-m1--z";
    stage(`${FROM}objects/${bad}`, text("too short"), { noChecksum: true });
    limits = { ...limits, requests: 1, inFlight: 2 };
    let token: string | undefined;
    const seen: number[] = [];
    let answer = await approve();
    for (; answer.body.hasMore; answer = await approve({ s3_promote_continuation_token: token })) {
      expect(answer.body).toMatchObject({ step: "s3_promote", s3_promote_pass: 0 });
      seen.push((answer.body.s3_promote_done as { objects: number }).objects);
      expect(row().storage_location).toBe("prepublish");
      expect(request().current_step).toBeNull();
      token = answer.body.s3_promote_continuation_token;
    }
    expect(seen).toEqual([2, 4, 6, 8, 10, 12]);
    expect(answer.body).toMatchObject({
      code: "promotion_file_not_right",
      promotion: { key: `${FROM}objects/${bad}` },
    });
    // Each file was asked about once.
    const asked = s3.calls("HeadObject").filter((c) => c.key.startsWith(`${FROM}objects/WORM`));
    expect(asked).toHaveLength(13);
    expect(s3.opCount("CopyObject")).toBe(0);
    await expectDeniable();
  });

  test("a continuation of another dataset's check skips nothing", async () => {
    stage(`${FROM}objects/WORM-s3-m1--old.txt`, text("old"), { noChecksum: true });
    const foreign = btoa(
      JSON.stringify({ checking: "nm000111", cursor: { after: "zzz", objects: 9, bytes: 9 } }),
    );
    const answer = await approve({ s3_promote_continuation_token: foreign });
    expect(answer.body.code).toBe("promotion_file_not_right");
  });

  test("a staged folder nobody knows: refused, not left behind", async () => {
    stage(`${FROM}surprise/file.txt`, text("?"));
    const answer = await refused("promotion_unknown_files");
    expect(answer.body.promotion?.key).toBe(`${FROM}surprise/`);
  });

  test("a listing S3 does not answer is not an empty one", async () => {
    stageData(text("one"));
    s3.inject("ListObjectsV2", { status: 403, code: "AccessDenied" });
    await refused("promotion_not_checked", 503);
    s3.clearFaults();
    s3.beforeOp("CopyObject", () =>
      s3.inject("ListObjectsV2", { status: 403, code: "AccessDenied" }),
    );
    const stopped = await approve();
    expect(stopped.status).toBe(500);
    expect(row().storage_location).toBe("promoting");
    s3.clearFaults();
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
  });

  test("an older CLI is refused: it would take the first answer for the end", async () => {
    const old = await approve({}, { "X-CLI-Version": "0.10.79" });
    expect(old.status).toBe(426);
    expect(old.body).toMatchObject({ minimum_version: "0.10.80" });
    expect(row().storage_location).toBe("prepublish");
    expect(request().status).toBe("requested");
    // It goes on publishing what needs no promotion.
    db.run("UPDATE datasets SET storage_location = 'public'");
    expect((await approve({}, { "X-CLI-Version": "0.10.79" })).status).not.toBe(426);
  });
});

describe("a staged file with a name NEMAR stores nothing under", () => {
  const RECORDING = text("a recording");
  const KEY = sha256Key(RECORDING);
  const THEIRS = `nm098700/objects/${KEY}`;
  /** What S3 was asked about any key but the dataset's own, listings apart. */
  const elsewhere = () =>
    s3.log.filter(
      (e) =>
        e.key !== "" &&
        e.op !== "ListObjectsV2" &&
        ![FROM, TO, "prepublish/access-probe.txt"].some((own) => e.key.startsWith(own)),
    );
  const expectTheirsUntouched = () => {
    expect(s3.versions(BUCKET, THEIRS)).toHaveLength(1);
    expect(bytesAt(THEIRS)).toBe("another dataset's");
    expect(at(THEIRS)?.lock).toBeUndefined();
    expect(elsewhere()).toEqual([]);
  };
  beforeEach(() => {
    stage(THEIRS, text("another dataset's"));
    stageData(text("one"));
  });

  test.each([
    `objects/${KEY}/../../../${THEIRS}`,
    `objects/../../${THEIRS}`,
    `version/../../../${THEIRS}`,
    `zarr/a.zarr/../../../../${THEIRS}`,
    `nemar-derivatives/../../../${THEIRS}`,
    `qa/../../../${THEIRS}`,
    `archives/../../../${THEIRS}`,
    "zarr/./x",
    "zarr/%2e%2E/x",
    "qa/..",
    "objects/notes.txt",
    `objects/${KEY}/x`,
    "objects/WORM-s1-m1--a//b",
  ])("%s: refused before anything is changed, and the request can be denied", async (name) => {
    stage(`${FROM}${name}`, RECORDING);
    const answer = await refused("promotion_file_name");
    expect(answer.body.promotion?.key).toBe(`${FROM}${name}`);
    expect(answer.body.error).toContain("administrator has to find out first what it is");
    expect(answer.body.error).not.toMatch(/nemar dataset push|remove|delete/i);
    expect(answer.body.error).not.toContain(name);
    expectTheirsUntouched();
    expect(s3.keys(BUCKET, TO)).toEqual([]);
    await expectDeniable();
    // Once it is gone, the depositor's next request goes through.
    s3.putDeleteMarker(BUCKET, `${FROM}${name}`);
    db.run("UPDATE publication_requests SET status = 'requested', denied_at = NULL");
    expectPromoted((await approveThrough()).last);
    expectTheirsUntouched();
  });

  test("it is looked for behind the first page, and in every call of a large check", async () => {
    for (let i = 0; i < 6; i++) stageData(text(`file ${i}`));
    stage(`${FROM}zarr/z/../../../${THEIRS}`, RECORDING);
    s3.setPageSize(2);
    limits.requests = 1;
    let token: string | undefined;
    let last = await approve();
    for (let calls = 1; last.body.hasMore && calls < 50; calls++) {
      expect(row().storage_location).toBe("prepublish");
      token = last.body.s3_promote_continuation_token;
      last = await approve({ s3_promote_continuation_token: token });
    }
    expect(token).toBeDefined();
    expect(last.body.code).toBe("promotion_file_name");
    expect(row().storage_location).toBe("prepublish");
    expectTheirsUntouched();
  });

  test.each([`objects/${KEY}/../../../${THEIRS}`, `zarr/../../../${THEIRS}`])(
    "%s that arrives while the others are copied stops it, and is not copied",
    async (name) => {
      s3.beforeOp("CopyObject", () => stage(`${FROM}${name}`, RECORDING));
      const answer = await approve();
      expect(answer.body.code).toBe("promotion_stopped");
      expect(answer.body.error).toContain("does not pass by itself");
      expect(answer.body.error).not.toContain(name);
      expect(record().stopped_key).toBe(`${FROM}${name}`);
      expectTheirsUntouched();
      s3.putDeleteMarker(BUCKET, `${FROM}${name}`);
      expectPromoted((await approveThrough()).last);
      expectTheirsUntouched();
    },
  );

  test("the look afterwards reports one, copies the others, and asks nothing about it", async () => {
    expectPromoted((await approveThrough()).last);
    db.run(
      "UPDATE dataset_promotions SET finished_at = datetime('now', '-200 minutes'), started_at = datetime('now', '-201 minutes')",
    );
    const names = [`objects/${KEY}/../../../${THEIRS}`, `zarr/../../../${THEIRS}`];
    for (const name of names) stage(`${FROM}${name}`, RECORDING);
    const late = stageData(text("late"));
    await withMailCapture(async (calls) => {
      expect(await checkLatePromotions(env())).toMatchObject({ kept: 1, checked: 0, failed: 0 });
      const [mail] = sendsTo(calls, ADMIN_MAIL).map((m) => JSON.stringify(m));
      for (const name of names) expect(mail).toContain(`${FROM}${name}`);
      expect(mail).toContain("NEMAR stores no file under such a name");
    });
    expect(bytesAt(`${TO}objects/${late}`)).toBe("late");
    expect(record().late_checked_at).toBeNull();
    expect(
      JSON.parse(record().late_kept as string).files.map((f: { public: string }) => f.public),
    ).toEqual(["unexpected", "unexpected"]);
    expectTheirsUntouched();
    for (const name of names) s3.putDeleteMarker(BUCKET, `${FROM}${name}`);
    expect(await checkLatePromotions(env())).toMatchObject({ kept: 0, checked: 1 });
  });

  test.each([
    ["a WORM key, the file's folders in it", "WORM-s4-m1797927853--sub/deep,32dir/a%b.edf"],
    ["a chunk of one", "WORM-s14-m1797927853-S10-C2--sub/a.edf"],
    ["a URL key", "URL-s4--http://127.0.0.1:62958/e/f.edf"],
    ["a URL key without a size", "URL--https://example.org/dir/"],
    ["a VURL key", "VURL-s4--http://127.0.0.1:62819/d/a.edf"],
    ["a VURL key without a size, with an empty segment", "VURL--http://example.org/d//b.edf,63q"],
    ["a key of an external backend", "XTEST-s4--a/b"],
  ])("%s, as git-annex writes it, is promoted, verified and locked", async (_name, key) => {
    stageData(text("four"), key);
    expectPromoted((await approveThrough()).last);
    expectAllCopied();
    expect(locked(`${TO}objects/${key}`)).toBe(true);
    // Where the key has no digest, S3's checksum of the two has to agree.
    expect(at(`${TO}objects/${key}`)?.crc64).toBe(at(`${FROM}objects/${key}`)?.crc64 as string);
  });

  test("a URL key's file that is not as long as it says is refused as any other is", async () => {
    stageData(text("five!"), "URL-s4--http://127.0.0.1:62958/e/f.edf");
    expect((await refused("promotion_file_not_right")).body.error).toContain("its key says 4");
  });

  describe("a data file whose key no request can name", () => {
    const KEYS = [
      "VURL--http://example.org/x/../y/b.edf",
      "URL-s11--http://example.org/./b.edf",
      "URL-s11--http://example.org/%2e%2E/b.edf",
      "XTEST-s11--a/../b",
    ];

    test.each(KEYS)(
      "%s: refused with what its depositor does, and nobody is told to remove it",
      async (key) => {
        stage(`${FROM}objects/${key}`, RECORDING);
        const { body } = await refused("promotion_file_address");
        expect(body.promotion?.key).toBe(`${FROM}objects/${key}`);
        expect(body.error).toContain("git annex migrate --backend=SHA256E");
        expect(body.error).toContain("Nothing is lost");
        expect(body.error).not.toMatch(/remove|delete/i);
        expect(body.error).not.toContain(key);
        expect(elsewhere()).toEqual([]);
        expect(bytesAt(`${FROM}objects/${key}`)).toBe("a recording");
        await expectDeniable();
        // The file under a key of its content, and then the old one hidden.
        stageData(RECORDING);
        s3.putDeleteMarker(BUCKET, `${FROM}objects/${key}`);
        db.run("UPDATE publication_requests SET status = 'requested', denied_at = NULL");
        expectPromoted((await approveThrough()).last);
        expect(bytesAt(`${TO}objects/${KEY}`)).toBe("a recording");
      },
    );

    test("one that arrives late is reported as what it may be, and stays", async () => {
      expectPromoted((await approveThrough()).last);
      db.run(
        "UPDATE dataset_promotions SET finished_at = datetime('now', '-200 minutes'), started_at = datetime('now', '-201 minutes')",
      );
      for (const key of KEYS) stage(`${FROM}objects/${key}`, RECORDING);
      await withMailCapture(async (calls) => {
        expect(await checkLatePromotions(env())).toMatchObject({ kept: 1, checked: 0, failed: 0 });
        const [mail] = sendsTo(calls, ADMIN_MAIL).map((m) => JSON.stringify(m));
        expect(mail).toContain("It may be a data file of the dataset: do not remove it");
        expect(mail).not.toContain("NEMAR stores no file under such a name");
        for (const key of KEYS) expect(mail).toContain(key);
      });
      expect(JSON.parse(record().late_kept as string).files).toMatchObject(
        KEYS.map(() => ({ public: "unaddressable" })),
      );
      expect(elsewhere()).toEqual([]);
    });
  });
});

describe("a license that keeps derivatives private", () => {
  for (const tier of ["noderiv", "unknown"]) {
    test(`${tier}: the entry is in the policy before the first copy, and stays`, async () => {
      db.query("UPDATE datasets SET license_tier = ?").run(tier);
      stageData(text("one"));
      const derived = "nemar-derivatives/run/file.json";
      stage(`${FROM}${derived}`, text("{}"));
      let before = false;
      s3.beforeOp("CopyObject", () => {
        before = isDerivativesPrivate(JSON.parse(s3.bucketPolicy() as string), BUCKET, ID);
      });
      expectPromoted(await approve());
      expect(before).toBe(true);
      expect(s3.opCount("PutBucketPolicy")).toBe(1);
      expectAllCopied();
      const stranger = (key: string) => realFetch(`${s3.url}/${BUCKET}/${key}`);
      expect((await stranger(`${TO}${derived}`)).status).toBe(403);
      expect((await stranger(`${TO}objects/${sha256Key(text("one"))}`)).status).toBe(200);
      expect((await stranger(`${FROM}objects/${sha256Key(text("one"))}`)).status).toBe(403);
    });
  }

  test("a policy with no room refuses before the request is marked", async () => {
    db.run("UPDATE datasets SET license_tier = 'noderiv'");
    stageData(text("one"));
    const ids: string[] = [];
    let policy = buildPublicAccessPolicy(BUCKET, ids);
    while (policyByteSize(policy) < MAX_BUCKET_POLICY_BYTES - 40) {
      ids.push(`on${String(ids.length * 10).padStart(6, "0")}`);
      policy = buildPublicAccessPolicy(BUCKET, ids);
    }
    s3.setBucketPolicy(policy);
    await withMailCapture(async () => {
      const answer = await approve();
      expect(answer.status, JSON.stringify(answer.body)).toBe(409);
      expect(answer.body.code).toBe("bucket_policy_full");
    });
    expect(row().storage_location).toBe("prepublish");
    expect(request().status).toBe("requested");
    expect(s3.opCount("PutBucketPolicy") + s3.opCount("CopyObject")).toBe(0);
  });
});

describe("the git-annex branch", () => {
  test("every field is kept, and a public address that names the old place moves with it", async () => {
    stageData(text("one"));
    const address = `https://${BUCKET}.s3.us-east-2.amazonaws.com`;
    origin(remoteLine(`partsize=1GiB protocol=https publicurl=${address}/${FROM}objects `));
    expectPromoted(await approve());
    const [old, now] = recordedLog().split("\n") as [string, string];
    const fields = (line: string) => line.split(" ").filter((w) => !w.startsWith("timestamp="));
    expect(fields(now)).toEqual(fields(old).map((w) => w.replaceAll("prepublish/", "")));
    expect(now).toContain(`publicurl=${address}/${TO}objects `);
    const stamp = (line: string) => Number(/timestamp=([\d.]+)s/.exec(line)?.[1]);
    expect(stamp(now)).toBeGreaterThan(stamp(old));
  });

  test("a line dated in the future is still outdated by the new one", async () => {
    stageData(text("one"));
    const future = Math.floor(Date.now() / 1000) + 86_400;
    origin(remoteLine().replace("1790000000.5s", `${future}.25s`));
    expectPromoted(await approve());
    expect(recordedLog()).toContain(`timestamp=${future + 1}s`);
  });

  test("a push that lands between the read and the write is kept", async () => {
    stageData(text("one"));
    const other =
      "99999999-2222-4333-8444-555555555555 name=lab type=directory timestamp=1790000001s";
    git.beforeNextRefMove(() => {
      const work = join(origins, "pusher");
      sh(origins, "git", "clone", "-q", "-b", "git-annex", join(origins, `${ID}.git`), work);
      Bun.spawnSync(["sh", "-c", 'cat >> "$0"', join(work, "remote.log")], {
        stdin: text(`${other}\n`),
      });
      sh(work, "git", "commit", "-qam", "another remote");
      sh(work, "git", "push", "-q", "origin", "git-annex");
    });
    expectPromoted(await approve());
    expect(recordedLog()).toContain(other);
    expect(recordedLog()).toContain(`fileprefix=${TO}objects/`);
  });

  test.each([
    [
      "two remotes of the name",
      () => remoteLine() + remoteLine().replace("1111", "2222"),
      "names 2",
    ],
    [
      "another uuid than the marker's",
      () => remoteLine().replace("1111", "2222"),
      "another remote",
    ],
    [
      "another dataset's place",
      () => remoteLine().replaceAll(ID, "nm000111"),
      "not this dataset's",
    ],
    ["no such remote, though there are files", () => "", "names no remote"],
    ["no branch, though there are files", () => null, "no git-annex branch"],
  ])("refused before anything is changed: %s", async (_name, log, says) => {
    stageData(text("one"));
    origin(log());
    const before = log() === null ? null : recordedLog();
    const answer = await refused("promotion_git_annex");
    expect(answer.body.error).toContain(says);
    if (before !== null) expect(recordedLog()).toBe(before);
    await expectDeniable();
    // Corrected, the depositor's next request goes through.
    origin(remoteLine());
    db.run("UPDATE publication_requests SET status = 'requested', denied_at = NULL");
    expectPromoted((await approveThrough()).last);
  });
});

describe("archives while a dataset is promoted", () => {
  const callback = (body: Record<string, unknown>) =>
    call(
      "POST",
      "/webhooks/archive-ready",
      { dataset_id: ID, version: "1.0.0", ...body },
      { headers: { "X-Webhook-Token": "standin-webhook-token" } },
    );

  test("a job refused meanwhile is neither counted nor dispatched again", async () => {
    db.run("UPDATE datasets SET storage_location = 'promoting', archive_retry_count = 0");
    expect((await callback({ status: "failed" })).status).toBe(200);
    await Promise.all(background);
    expect({ counted: row().archive_retry_count, dispatched }).toEqual({
      counted: 0,
      dispatched: 0,
    });
    // The daily sweep leaves it alone as well.
    db.run("UPDATE datasets SET archive_status = 'failed', sweep_stamps = '{}'");
    db.query(
      "INSERT INTO dataset_versions (dataset_id, version, doi, provider) VALUES (?, '1.0.0', '10.5072/x.v1.0.0', 'ezid')",
    ).run(ID);
    const { ARCHIVE_RETRY_SWEEP_QUERY } = await import("../src/services/archive-retry");
    const swept = () => db.query(ARCHIVE_RETRY_SWEEP_QUERY).all(3).length;
    expect(swept()).toBe(0);
    // Of a dataset that is not being moved, both are done.
    db.run("UPDATE datasets SET storage_location = 'public'");
    expect(swept()).toBe(1);
    expect((await callback({ status: "failed" })).status).toBe(200);
    await Promise.all(background);
    expect({ counted: row().archive_retry_count, dispatched }).toEqual({
      counted: 1,
      dispatched: 1,
    });
  });

  test("a zip a job from before wrote to the staged storage does not make the row ready", async () => {
    stageData(text("one"));
    expectPromoted((await approveThrough()).last);
    stage(`${FROM}archives/${ID}_v1.0.0.zip`, text("zip"));
    const late = await callback({ status: "ready", size: 3 });
    expect(late.body).toMatchObject({ applied: false });
    expect(row().archive_status).toBeNull();
    s3.putObject(BUCKET, `${TO}archives/${ID}_v1.0.0.zip`, text("zip"));
    expect((await callback({ status: "ready", size: 3 })).body).not.toHaveProperty("applied");
    expect(row().archive_status).toBe("ready");
  });
});

test("a deleted dataset leaves no promotion behind for an id that comes back", async () => {
  stageData(text("one"));
  expectPromoted((await approveThrough()).last);
  expect(record()).not.toBeNull();
  const { deleteDatasetCascade } = await import("../src/services/deletion");
  // As production, which alone may delete such an id; the repository it deletes is the stand-in's.
  const production = env({ ENVIRONMENT: "production" });
  const { steps } = await deleteDatasetCascade(realD1(db), production, ID, { skipS3: true });
  expect(steps.d1.success).toBe(true);
  expect(db.query("SELECT COUNT(*) AS n FROM dataset_promotions").get()).toEqual({ n: 0 });
});

describe("the look afterwards", () => {
  async function promoted(minutesAgo: number): Promise<void> {
    stageData(text("one"));
    stage(`${FROM}version/v1.0.0.json`, text("{}"));
    expectPromoted((await approveThrough()).last);
    db.query(
      "UPDATE dataset_promotions SET finished_at = datetime('now', ?), started_at = datetime('now', ?)",
    ).run(`-${minutesAgo} minutes`, `-${minutesAgo + 1} minutes`);
  }

  test("a file that arrived after the last listing is copied by the same rules, once, two hours later", async () => {
    await promoted(100);
    const late = stageData(text("late"));
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 0 });
    expect(at(`${TO}objects/${late}`)).toBeUndefined();

    db.run("UPDATE dataset_promotions SET finished_at = datetime('now', '-131 minutes')");
    const deletes = s3.opCount("DeleteObject");
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, copied: 1, failed: 0 });
    expectAllCopied();
    expect(s3.opCount("DeleteObject")).toBe(deletes);
    expect(record().late_checked_at).toBeTruthy();
    s3.log.length = 0;
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 0 });
    expect(s3.log).toEqual([]);
  });

  const VERSION = "version/v1.0.0.json";
  const DAYS_AGO = "2026-01-01T00:00:00.000Z";
  const age = (key: string) => {
    (at(key) as { lastModified: string }).lastModified = DAYS_AGO;
  };

  test.each([
    ["another size", '{"made":"by the publication"}'],
    ["the same size", "[]"],
  ])(
    "a public file the publication made anew, with %s, is never written over",
    async (_n, made) => {
      await promoted(200);
      age(`${FROM}${VERSION}`);
      s3.putObject(BUCKET, `${TO}${VERSION}`, text(made));
      s3.log.length = 0;
      expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, copied: 0, kept: 0 });
      expect(bytesAt(`${TO}${VERSION}`)).toBe(made);
      expect(record().late_checked_at).toBeTruthy();
      expect(s3.log.filter((e) => e.op === "CopyObject")).toEqual([]);
    },
  );

  /** The text of each mail to the administrators. */
  const mailed = (calls: Parameters<typeof sendsTo>[0]) =>
    sendsTo(calls, ADMIN_MAIL).map((m) => JSON.stringify(m));

  test("a public file that is missing is not brought back: a person says whether it was deleted on purpose", async () => {
    await promoted(200);
    age(`${FROM}${VERSION}`);
    s3.putDeleteMarker(BUCKET, `${TO}${VERSION}`);
    stage(`${FROM}qa/late.html`, text("<p>late"));
    await withMailCapture(async (calls) => {
      expect(await checkLatePromotions(env())).toMatchObject({ checked: 0, copied: 1, kept: 1 });
      const [mail, ...more] = mailed(calls);
      expect(more).toEqual([]);
      expect(mail).toContain(`The public file is missing: ${FROM}${VERSION}.`);
      expect(mail).not.toContain("other content");
    });
    expect(at(`${TO}${VERSION}`)?.deleteMarker ?? true).toBe(true);
    // One that was written since is copied, as before.
    expect(bytesAt(`${TO}qa/late.html`)).toBe("<p>late");
    expect(record().late_checked_at).toBeNull();
    expect(JSON.parse(record().late_kept as string).files).toMatchObject([
      { key: `${FROM}${VERSION}`, public: "missing" },
    ]);
    // Told once.
    db.run("UPDATE audit_log SET timestamp = datetime(timestamp, '-2 days')");
    await withMailCapture(async (calls) => {
      expect(await checkLatePromotions(env())).toMatchObject({ checked: 0, kept: 1 });
      expect(mailed(calls)).toEqual([]);
    });
    // It was on purpose: the staged one goes too, and the look finishes.
    s3.putDeleteMarker(BUCKET, `${FROM}${VERSION}`);
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, kept: 0 });
    expect(record().late_checked_at).toBeTruthy();
    expect(at(`${TO}${VERSION}`)?.deleteMarker ?? true).toBe(true);
  });

  test("a file that landed late under the date its upload began is not lost: it is settled by copying it", async () => {
    await promoted(200);
    // Never at the public root, and dated before the promotion.
    const landed = "zarr/store/c/0";
    stage(`${FROM}${landed}`, text("landed late"));
    age(`${FROM}${landed}`);
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 0, copied: 0, kept: 1 });
    expect(at(`${TO}${landed}`)).toBeUndefined();
    expect(record().late_checked_at).toBeNull();
    s3.putObject(BUCKET, `${TO}${landed}`, text("landed late"));
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, kept: 0 });
    expect(record().late_checked_at).toBeTruthy();
  });

  test("what a promotion leaves behind by design is never reported", async () => {
    stage(`${FROM}archives/${ID}_v1.0.0.zip`, text("zip"));
    await promoted(200);
    // One from before, and one that was written since.
    age(`${FROM}archives/${ID}_v1.0.0.zip`);
    stage(`${FROM}archives/${ID}_v1.0.1.zip`, text("another zip"));
    await withMailCapture(async (calls) => {
      expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, copied: 0, kept: 0 });
      expect(mailed(calls)).toEqual([]);
    });
    expect(record().late_checked_at).toBeTruthy();
    expect(s3.keys(BUCKET, `${TO}archives/`)).toEqual([]);
  });

  test.each([
    ["another size", '{"arrived":"late"}'],
    ["the same size", "[]"],
  ])(
    "a late staged file of %s: the public one stays, and it is told once until it is settled",
    async (_n, late) => {
      await promoted(200);
      stage(`${FROM}${VERSION}`, text(late));
      const look = (outcome: object) => async (calls: Parameters<typeof sendsTo>[0]) => {
        expect(await checkLatePromotions(env())).toMatchObject({ failed: 0, ...outcome });
        expect(bytesAt(`${TO}${VERSION}`)).toBe("{}");
        return sendsTo(calls, ADMIN_MAIL).map((m) => m.subject);
      };
      const newDay = () =>
        db.run("UPDATE audit_log SET timestamp = datetime(timestamp, '-2 days')");
      const subject = `[NEMAR] ALERT: staged files of ${ID} need a decision after its publication`;

      await withMailCapture(async (calls) => {
        expect(await look({ checked: 0, kept: 1 })(calls)).toEqual([subject]);
      });
      // The staged copy may not be deleted, and the record says why.
      expect(record()).toMatchObject({ late_checked_at: null, late_cursor: null });
      expect(JSON.parse(record().late_kept as string)).toMatchObject({
        count: 1,
        files: [{ key: `${FROM}${VERSION}`, public: "differs" }],
        told: true,
      });
      // The next days it is looked at again, and nobody is mailed again.
      newDay();
      await withMailCapture(async (calls) => {
        expect(await look({ checked: 0, kept: 1 })(calls)).toEqual([]);
      });
      // Another file is news.
      stage(`${FROM}${VERSION}`, text(`${late} `));
      await withMailCapture(async (calls) => {
        expect(await look({ checked: 0, kept: 1 })(calls)).toEqual([subject]);
      });
      // Settled in the bucket: the staged one is deleted, and the look finishes.
      s3.putDeleteMarker(BUCKET, `${FROM}${VERSION}`);
      await withMailCapture(async (calls) => {
        expect(await look({ checked: 1, kept: 0 })(calls)).toEqual([]);
      });
      expect(record()).toMatchObject({ late_kept: null });
      expect(record().late_checked_at).toBeTruthy();
    },
  );

  test("settled the other way: the public file made the same", async () => {
    await promoted(200);
    stage(`${FROM}${VERSION}`, text("[1]"));
    expect(await checkLatePromotions(env())).toMatchObject({ kept: 1 });
    s3.putObject(BUCKET, `${TO}${VERSION}`, text("[1]"));
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, kept: 0 });
    expect(record().late_checked_at).toBeTruthy();
  });

  test("a mail that was not delivered is tried again", async () => {
    await promoted(200);
    stage(`${FROM}${VERSION}`, text("[1]"));
    // No recipient the test Worker may mail.
    expect(await checkLatePromotions(env({ DEV_ADMIN_NOTIFICATIONS: "" }))).toMatchObject({
      kept: 1,
    });
    expect(JSON.parse(record().late_kept as string).told).toBe(false);
    await withMailCapture(async (calls) => {
      await checkLatePromotions(env());
      expect(sendsTo(calls, ADMIN_MAIL)).toHaveLength(1);
    });
  });

  test("a kept file found in one run is not forgotten by the run that ends the look", async () => {
    await promoted(200);
    stage(`${FROM}${VERSION}`, text("[1]"));
    stage(`${FROM}zarr/a`, text("a"));
    stage(`${FROM}zarr/b`, text("b"));
    s3.setPageSize(1);
    // One page a run: the look takes several, and the kept file is in the middle of each pass.
    const real = Date.now;
    let runs = 0;
    try {
      for (; runs < 30; runs++) {
        // The clock jumps past the run's time after its first few requests.
        let asked = 0;
        Date.now = () => real() + (++asked > 6 ? 200_000 : 0);
        const { unfinished } = await checkLatePromotions(env());
        if (unfinished === 0) break;
        expect(record().late_checked_at).toBeNull();
      }
    } finally {
      Date.now = real;
    }
    expect(runs).toBeGreaterThan(1);
    expect(JSON.parse(record().late_kept as string).count).toBe(1);
    expect(record().late_checked_at).toBeNull();
  });

  test("datasets that wait for a person do not take the turn of the others", async () => {
    const add = (id: string, hours: number) => {
      db.query(
        `INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, storage_location)
         SELECT ?1, ?1, owner_user_id, 'public', 'public' FROM datasets WHERE dataset_id = ?2`,
      ).run(id, ID);
      db.query(
        `INSERT INTO dataset_promotions (dataset_id, run_id, started_at, finished_at)
         VALUES (?1, 'r', datetime('now', ?2), datetime('now', ?2))`,
      ).run(id, `-${hours} hours`);
    };
    // As many as a run takes, all waiting, and one that finished after them.
    for (let i = 0; i < 10; i++) {
      const id = `nm0987${40 + i}`;
      add(id, 5);
      stage(`prepublish/${id}/${VERSION}`, text("[1]"));
      s3.putObject(BUCKET, `${id}/${VERSION}`, text("{}"));
    }
    add("nm098750", 3);
    expect(await checkLatePromotions(env())).toMatchObject({ kept: 10, checked: 0 });
    expect(await checkLatePromotions(env())).toMatchObject({ kept: 9, checked: 1 });
  });

  test("files settled before are not asked about again", async () => {
    await promoted(200);
    for (const v of s3.keys(BUCKET, FROM)) {
      const current = at(v);
      if (current) current.lastModified = "2026-01-01T00:00:00.000Z";
    }
    s3.log.length = 0;
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 1, copied: 0 });
    expect(new Set(s3.log.map((e) => e.op))).toEqual(new Set(["ListObjectsV2"]));
  });

  test("one that cannot be copied is reported and tried again, and the run fails", async () => {
    await promoted(200);
    const bad = stageData(text("not what it says"), sha256Key(text("what it says ...")));
    await withMailCapture(async (calls) => {
      expect(await checkLatePromotions(env())).toMatchObject({ checked: 0, failed: 1 });
      const [mail] = sendsTo(calls, ADMIN_MAIL);
      expect(mail?.subject).toContain(ID);
    });
    expect(at(`${TO}objects/${bad}`)).toBeUndefined();
    expect(record().late_checked_at).toBeNull();
    s3.putDeleteMarker(BUCKET, `${FROM}objects/${bad}`);
    expect(await checkLatePromotions(env())).toMatchObject({ checked: 1 });
  });

  test("it runs in production only", async () => {
    await promoted(200);
    s3.log.length = 0;
    expect(await runPromotionLateCheck(env())).toMatchObject({ skipped: true, checked: 0 });
    expect(s3.log).toEqual([]);
  });
});
