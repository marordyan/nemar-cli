/**
 * A dataset whose promotion is over, with its staged copy still there: what the tests of the staged copy's
 * deletion start from (#3323). The promotion and the late look are the Worker's own code over real SQLite
 * with every migration, an S3 stand-in that keeps bytes, versions, locks and checksums, and a local GitHub
 * over a real bare repository, so its git-annex branch holds real commits.
 *
 * NOTHING LEAVES THE MACHINE. Every address is 127.0.0.1; a request the Worker's code makes to another host
 * is answered 503 here, recorded in `strangers`, and never sent. git runs with `file` as its one protocol.
 *
 * Dates are set, not waited for: staged files 20 days ago, public ones 15 days ago, a minute before the
 * promotion ended.
 */

import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annexMarkerKey, promotionRoots } from "../../../shared/storage-location.js";
import { type GithubGitStandin, githubOver } from "../../../test/helpers/github-git-standin";
import { type S3Standin, startS3Standin } from "../../../test/scrub/helpers/s3-standin";
import { buildPublicAccessPolicy } from "../../src/services/bucket-policy";
import { checkLatePromotions, promoteForApproval } from "../../src/services/promotion";
import { applyObjectLockBatch, s3OptionsFromEnv } from "../../src/services/s3";
import type { Bindings } from "../../src/types/bindings";
import { CAPTURE_EMAIL } from "./cloudflare-email";
import { freshDb, realD1 } from "./d1";

export const BUCKET = "nemar";
export const REGION = "us-east-2";
export const UUID = "11111111-2222-4333-8444-555555555555";
export const ADMIN_MAIL = "cleanup-admin@example.org";
export const DAY = 86_400_000;

export const text = (value: string) => new TextEncoder().encode(value);
export const sha256Key = (data: Uint8Array, ext = ".edf") =>
  `SHA256E-s${data.length}--${new Bun.CryptoHasher("sha256").update(data).digest("hex")}${ext}`;

export interface PromotedWorld {
  db: Database;
  s3: S3Standin;
  git: GithubGitStandin;
  /** The GitHub API's stand-in. */
  githubUrl: string;
  origins: string;
  /** What the Worker asked of any other host. */
  strangers: string[];
  /** While true, GitHub answers 500 about the git-annex branch. */
  annexBranchAway: boolean;
  env(extra?: Partial<Bindings>): Bindings;
  /**
   * Stage `files` (paths under the dataset's root) for `id` and promote it. Returns its two roots. The
   * marker is locked as the publication's `s3_lock` step locks it.
   */
  promoted(id: string, files: Record<string, Uint8Array>): Promise<{ from: string; to: string }>;
  /** Date the current object at `key`, in milliseconds. */
  date(key: string, at: number): void;
  /** The current object's text, or null when there is none. */
  read(key: string): string | null;
  record(id: string): Record<string, string | null>;
  /** `remote.log` on origin's git-annex branch. */
  recordedLog(id: string): string;
  /** Add a commit to origin's git-annex branch that appends `line` to `remote.log`, as a push would. */
  pushRemoteLine(id: string, line: string): void;
  /** The line git-annex writes for the remote at the staged place, dated `seconds`. */
  stagedLine(id: string, seconds: number): string;
  stop(): void;
}

export function startPromotedWorld(): PromotedWorld {
  const origins = mkdtempSync(join(tmpdir(), "nemar-staged-copy-"));
  const db = freshDb();
  const s3 = startS3Standin({ region: REGION, modelChecksums: true, requireSessionToken: true });
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
  const git = githubOver(origins);
  const strangers: string[] = [];
  const realFetch = globalThis.fetch;

  const github = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (world.annexBranchAway && new URL(req.url).href.includes("git-annex")) {
        return Response.json({ message: "stand-in" }, { status: 500 });
      }
      return (await git.answer(req)) ?? Response.json({ private: false, default_branch: "main" });
    },
  });
  const githubUrl = `http://127.0.0.1:${github.port}`;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = githubUrl;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    strangers.push(url.hostname);
    return new Response("stand-in", { status: 503 });
  }) as typeof fetch;

  db.query(
    `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified)
     VALUES ('cleanup', ?, 'x', 'cleanup-gh', 'approved', 'admin', 1)`,
  ).run(ADMIN_MAIL);
  const { id: adminId } = db.query("SELECT MAX(id) AS id FROM users").get() as { id: number };

  function sh(cwd: string, ...cmd: string[]): string {
    const r = Bun.spawnSync(cmd, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: origins,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.org",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.org",
      },
    });
    if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  }

  const stagedLine = (id: string, seconds: number) =>
    `${UUID} autoenable=true bucket=${BUCKET} encryption=none fileprefix=${promotionRoots(id).source}objects/ name=nemar-s3 type=S3 timestamp=${seconds}s\n`;

  function pushRemoteLine(id: string, line: string): void {
    const work = join(origins, `work-${crypto.randomUUID()}`);
    sh(origins, "git", "clone", "-q", "-b", "git-annex", join(origins, `${id}.git`), work);
    Bun.spawnSync(["sh", "-c", 'cat >> "$0"', join(work, "remote.log")], { stdin: text(line) });
    sh(work, "git", "add", "-A");
    sh(work, "git", "commit", "-qm", "update");
    sh(work, "git", "push", "-q", "origin", "git-annex");
    rmSync(work, { recursive: true, force: true });
  }

  const world: PromotedWorld = {
    db,
    s3,
    git,
    githubUrl,
    origins,
    strangers,
    annexBranchAway: false,
    env: (extra = {}) =>
      ({
        DB: realD1(db),
        ENVIRONMENT: "test",
        S3_BUCKET: BUCKET,
        AWS_REGION: REGION,
        AWS_ACCESS_KEY_ID: "AKIASTANDINONLY00000",
        AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
        S3_ENDPOINT_URL: `${s3.url}/${BUCKET}`,
        GITHUB_ADMIN_PAT: "standin",
        DEV_ADMIN_NOTIFICATIONS: "1",
        DEV_EMAIL_ALLOWLIST: ADMIN_MAIL,
        EMAIL: CAPTURE_EMAIL,
        FROM_EMAIL: "NEMAR <noreply@nemar.org>",
        ...extra,
      }) as Bindings,
    async promoted(id, files) {
      const { source, destination } = promotionRoots(id);
      const bare = join(origins, `${id}.git`);
      sh(origins, "git", "init", "-q", "--bare", "-b", "main", bare);
      const first = join(origins, `first-${id}`);
      sh(origins, "git", "init", "-q", "-b", "git-annex", first);
      await Bun.write(join(first, "remote.log"), stagedLine(id, 1_790_000_000));
      sh(first, "git", "add", "-A");
      sh(first, "git", "commit", "-qm", "update");
      sh(first, "git", "push", "-q", bare, "git-annex");

      db.query(
        `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, storage_location, license_tier)
         VALUES (?, 'Promoted', ?, ?, 'private', 'prepublish', 'permissive')`,
      ).run(id, adminId, `nemarDatasets/${id}`);
      s3.putObject(BUCKET, annexMarkerKey(source), text(UUID));
      for (const [path, data] of Object.entries(files)) {
        s3.putObject(BUCKET, `${source}${path}`, data);
      }

      const env = world.env();
      let continuation: string | undefined;
      for (;;) {
        const outcome = await promoteForApproval({
          env,
          datasetId: id,
          repoName: id,
          pat: "standin",
          approverId: adminId,
          requestId: 0,
          continuation,
          onStart: async () => {},
        });
        if (outcome.kind === "done") break;
        if (outcome.kind !== "more") throw new Error(`the promotion did not end: ${outcome.error}`);
        continuation = outcome.continuation;
      }
      const locked = await applyObjectLockBatch(s3OptionsFromEnv(env), destination);
      if (locked.failed.length > 0 || locked.hasMore) throw new Error("the lock step did not end");

      const now = Date.now();
      for (const key of s3.keys(BUCKET, source)) world.date(key, now - 20 * DAY);
      for (const key of s3.keys(BUCKET, destination)) world.date(key, now - 15 * DAY - 60_000);
      db.query(
        "UPDATE dataset_promotions SET started_at = datetime('now', '-15 days', '-1 hour'), finished_at = datetime('now', '-15 days') WHERE dataset_id = ?",
      ).run(id);
      const late = await checkLatePromotions(env);
      if (late.checked !== 1) throw new Error("the late look did not end");
      return { from: source, to: destination };
    },
    date(key, at) {
      const object = s3.current(BUCKET, key);
      if (!object) throw new Error("nothing to date there");
      object.lastModified = new Date(at).toISOString();
    },
    read(key) {
      const found = s3.current(BUCKET, key);
      return found ? new TextDecoder().decode(found.data) : null;
    },
    record: (id) =>
      db.query("SELECT * FROM dataset_promotions WHERE dataset_id = ?").get(id) as Record<
        string,
        string | null
      >,
    recordedLog: (id) => sh(join(origins, `${id}.git`), "git", "show", "git-annex:remote.log"),
    pushRemoteLine,
    stagedLine,
    stop() {
      globalThis.fetch = realFetch;
      (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
      github.stop(true);
      s3.stop();
      db.close(false);
      rmSync(origins, { recursive: true, force: true });
    },
  };
  return world;
}
