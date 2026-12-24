/**
 * A staged dataset with an open publication request, approved through the Worker's own routes, for the tests of the
 * lanes its files are copied in (ADR 0195, #3343). Real SQLite with every migration, real bytes at an S3 stand-in
 * that keeps versions, locks and checksums, a local GitHub over a real bare repository, and a queue that delivers
 * when the test says so (`driven-queue.ts`).
 *
 * The approval goes past the promotion and stops at `tag_protect`, the first step this GitHub does not know.
 *
 * NOTHING LEAVES THE MACHINE: a request to another host is answered 503 here and recorded in `strangers`.
 */

import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annexMarkerKey, promotionRoots } from "../../../shared/storage-location.js";
import { githubOver } from "../../../test/helpers/github-git-standin";
import {
  type S3Standin,
  type Snapshot,
  startS3Standin,
} from "../../../test/scrub/helpers/s3-standin";
import worker from "../../src/index";
import { buildPublicAccessPolicy } from "../../src/services/bucket-policy";
import type { LaneLimits } from "../../src/services/copy-lanes";
import type { CopyLimits } from "../../src/services/promotion-copy";
import { hashApiKey } from "../../src/services/token";
import type { Bindings } from "../../src/types/bindings";
import { freshDb, realD1, wrapD1 } from "./d1";
import { type DrivenQueue, drivenQueue } from "./driven-queue";
import { mainRefAnswer, markDatasetScreensClean } from "./identifier-screen";

export const ID = "nm098766";
export const BUCKET = "nemar";
export const MIB = 1024 ** 2;
export const { source: FROM, destination: TO } = promotionRoots(ID);
export const ADMIN_KEY = "lanes-admin-key-0123456789abcdef0123456789abcdef";
const UUID = "11111111-2222-4333-8444-555555555555";

export const text = (value: string) => new TextEncoder().encode(value);
export const sha256Key = (data: Uint8Array, ext = ".edf") =>
  `SHA256E-s${data.length}--${new Bun.CryptoHasher("sha256").update(data).digest("hex")}${ext}`;

export interface Answer {
  status: number;
  body: Record<string, unknown> & {
    error?: string;
    code?: string;
    step?: string;
    hasMore?: boolean;
    s3_promote_continuation_token?: string;
    s3_promote_pass?: number;
    s3_promote_done?: { objects: number; bytes: number };
    s3_promote_total?: { objects: number; bytes: number } | null;
    s3_lock_continuation_token?: string;
    s3_lock_total?: number;
    s3_lock_batch_count?: number;
    promotion?: { phase?: string; key?: string | null };
  };
}

export interface PublishingWorld {
  db: Database;
  s3: S3Standin;
  queue: DrivenQueue;
  strangers: string[];
  /** What the Worker is told of its limits; a test changes it. */
  limits: Partial<CopyLimits> & { lanes: Partial<LaneLimits> };
  /** The Worker's bindings; `d1` stands before the database when it is set. */
  env(extra?: Partial<Bindings>): Bindings;
  d1: ((real: D1Database) => D1Database) | null;
  /** While false, the queue is not bound. */
  bound: boolean;
  stage(path: string, data: Uint8Array): void;
  /** Stage a data file under the key of its content; the key. */
  stageData(data: Uint8Array, key?: string): string;
  /** Hand a request to the Worker, as the address of the API would. */
  handle(request: Request): Promise<Response>;
  call(method: string, path: string, body?: unknown): Promise<Answer>;
  approve(body?: Record<string, unknown>): Promise<Answer>;
  /** Approve as the CLI does until an answer has no more, delivering what is on the queue between two calls. */
  publish(atOnce?: number): Promise<Answer>;
  /** The dataset's row, its request's, its run's and its lanes'. */
  row(): Record<string, unknown>;
  request(): Record<string, string | null>;
  run(): Record<string, string | number | null> | null;
  lanes(): Array<Record<string, string | number | null>>;
  promotion(): Record<string, string | number | null> | null;
  /**
   * Cut a call off before its write number `writes + 1`, to the bucket or the database: from then on nothing it asks
   * for happens or is answered. Until {@link revive}. `cut.off` says whether it came to that.
   */
  cut(writes: number): { off: boolean };
  revive(): void;
  /**
   * Put everything back to how it was at `bucket` (a snapshot of the stand-in), before the first approval: for a test
   * that does one publication many times. What is recorded on GitHub stays, so no approval may have ended one.
   */
  again(bucket: Snapshot): void;
  /** As if two minutes had passed: every lease and delay that was running is over, and nothing has moved since. */
  timePasses(): void;
  stop(): Promise<void>;
}

export async function startPublishingWorld(): Promise<PublishingWorld> {
  const origins = mkdtempSync(join(tmpdir(), "nemar-lanes-"));
  const db = freshDb();
  const s3 = startS3Standin({ region: "us-east-2", modelChecksums: true });
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
  const git = githubOver(origins);
  const strangers: string[] = [];
  const background: Promise<unknown>[] = [];
  const queue = drivenQueue();
  const realFetch = globalThis.fetch;
  let cutter: { left: number; state: { off: boolean } } | null = null;
  const live = (writes: boolean) => {
    if (cutter === null) return;
    if (writes && cutter.left-- <= 0) cutter.state.off = true;
    if (cutter.state.off) throw new TypeError("this call was cut off (test)");
  };

  const github = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const known = mainRefAnswer(req) ?? (await git.answer(req));
      if (known) return known;
      const path = new URL(req.url).pathname;
      if (path === `/repos/nemarDatasets/${ID}`) {
        return req.method === "DELETE"
          ? new Response(null, { status: 204 })
          : Response.json({ private: true });
      }
      return Response.json({ message: "stand-in" }, { status: 400 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.port === new URL(s3.url).port) {
      const method = input instanceof Request ? input.method : (init?.method ?? "GET");
      live(method !== "GET" && method !== "HEAD");
    }
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    strangers.push(url.hostname);
    return new Response("stand-in", { status: 503 });
  }) as typeof fetch;

  const sh = (cwd: string, ...cmd: string[]): string => {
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
  };
  const bare = join(origins, `${ID}.git`);
  sh(origins, "git", "init", "-q", "--bare", "-b", "main", bare);
  const tree = sh(bare, "git", "hash-object", "-w", "-t", "tree", "/dev/null");
  sh(bare, "git", "update-ref", "refs/heads/main", sh(bare, "git", "commit-tree", tree, "-m", "x"));
  const work = join(origins, "work");
  sh(origins, "git", "init", "-q", "-b", "git-annex", work);
  await Bun.write(
    join(work, "remote.log"),
    `${UUID} autoenable=true bucket=${BUCKET} encryption=none fileprefix=${FROM}objects/ name=nemar-s3 type=S3 timestamp=1790000000.5s\n`,
  );
  sh(work, "git", "add", "-A");
  sh(work, "git", "commit", "-qm", "update");
  sh(work, "git", "push", "-q", bare, "git-annex");

  const { id } = db
    .query<{ id: number }, []>(
      `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, given_name, family_name)
       VALUES ('lanes', 'lanes-admin@example.org', 'x', 'lanes-gh', 'approved', 'admin', 1, 'La', 'Nes') RETURNING id`,
    )
    .get() as { id: number };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, storage_location, license_tier)
     VALUES (?, 'In lanes', ?, ?, 'private', 'prepublish', 'permissive')`,
  ).run(ID, id, `nemarDatasets/${ID}`);
  db.query(
    `INSERT INTO publication_requests (dataset_id, status, requested_by, requested_at, steps_completed)
     VALUES (?, 'requested', ?, datetime('now'), '[]')`,
  ).run(ID, id);
  markDatasetScreensClean(db, ID);

  const WRITES = /^\s*(INSERT|UPDATE|DELETE)/i;
  const cuttable = (real: D1Database) =>
    wrapD1(
      real,
      (sql) => live(WRITES.test(sql)),
      (statements) => live(statements.some(({ sql }) => WRITES.test(sql))),
    );
  const one = <T>(sql: string) => db.query<T, [string]>(sql).get(ID);
  const world: PublishingWorld = {
    db,
    s3,
    queue,
    strangers,
    limits: {
      singleCopyMaxBytes: 6 * MIB,
      partBytes: 5 * MIB,
      lanes: { files: 3, waitMs: 0, pollMs: 1, retryMs: 1 },
    },
    d1: null,
    bound: true,
    env: (extra = {}) =>
      ({
        DB: cuttable(world.d1 ? world.d1(realD1(db)) : realD1(db)),
        ENVIRONMENT: "test",
        S3_BUCKET: BUCKET,
        AWS_REGION: "us-east-2",
        AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
        AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
        S3_ENDPOINT_URL: `${s3.url}/${BUCKET}`,
        GITHUB_ADMIN_PAT: "standin",
        PROMOTION_TEST_LIMITS: JSON.stringify(world.limits),
        ...(world.bound ? { COPY_LANES: queue.queue } : {}),
        ...extra,
      }) as Bindings,
    stage: (path, data) => {
      s3.putObject(BUCKET, `${FROM}${path}`, data);
    },
    stageData(data, key = sha256Key(data)) {
      world.stage(`objects/${key}`, data);
      return key;
    },
    handle: async (request) =>
      worker.fetch(request, world.env(), {
        waitUntil: (p: Promise<unknown>) => background.push(p.catch(() => {})),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext),
    async call(method, path, body) {
      const response = await world.handle(
        new Request(`https://api.nemar.org${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${ADMIN_KEY}`,
            "Content-Type": "application/json",
            "X-CLI-Version": "0.10.80",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Answer["body"] };
    },
    approve: (body = {}) =>
      world.call("POST", `/admin/publish/${ID}/approve`, {
        resume: true,
        skip_ci_check: true,
        ...body,
      }),
    async publish(atOnce = 4) {
      let token: string | undefined;
      for (let calls = 0; calls < 50; calls++) {
        const answer = await world.approve({ s3_promote_continuation_token: token });
        if (!answer.body.hasMore) return answer;
        token = answer.body.s3_promote_continuation_token;
        await queue.drain(world.env(), { atOnce });
      }
      throw new Error("the publication did not go on");
    },
    row: () =>
      one("SELECT storage_location, visibility FROM datasets WHERE dataset_id = ?") as Record<
        string,
        unknown
      >,
    request: () =>
      one(
        "SELECT status, current_step, last_error, steps_completed FROM publication_requests WHERE dataset_id = ? ORDER BY id DESC LIMIT 1",
      ) as Record<string, string | null>,
    run: () => one("SELECT * FROM copy_runs WHERE dataset_id = ?"),
    lanes: () =>
      db
        .query<Record<string, string | number | null>, [string]>(
          "SELECT * FROM copy_lanes WHERE dataset_id = ? ORDER BY lane",
        )
        .all(ID),
    promotion: () => one("SELECT * FROM dataset_promotions WHERE dataset_id = ?"),
    cut(writes) {
      cutter = { left: writes, state: { off: false } };
      return cutter.state;
    },
    revive() {
      cutter = null;
    },
    again(bucket) {
      queue.waiting.length = 0;
      for (const table of ["copy_lanes", "copy_runs", "dataset_promotions"]) {
        db.run(`DELETE FROM ${table}`);
      }
      db.run("UPDATE datasets SET storage_location = 'prepublish', visibility = 'private'");
      db.run(
        "UPDATE publication_requests SET status = 'requested', current_step = NULL, last_error = NULL, steps_completed = '[]'",
      );
      s3.forgetUploads();
      s3.restore(bucket);
    },
    timePasses() {
      for (const message of queue.waiting) message.delaySeconds = 0;
      db.run(
        "UPDATE copy_lanes SET lease_until = datetime(lease_until, '-3 minutes') WHERE lease IS NOT NULL",
      );
      db.run("UPDATE copy_lanes SET moved_at = datetime(moved_at, '-3 minutes')");
      db.run(
        "UPDATE copy_runs SET sent_at = datetime(sent_at, '-3 minutes'), pass_started_at = datetime(pass_started_at, '-3 minutes')",
      );
    },
    async stop() {
      await Promise.all(background);
      globalThis.fetch = realFetch;
      (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
      github.stop(true);
      s3.stop();
      db.close(false);
      rmSync(origins, { recursive: true, force: true });
    },
  };
  world.stage(annexMarkerKey(FROM).slice(FROM.length), text(UUID));
  return world;
}
