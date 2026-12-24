/**
 * A private dataset from before `prepublish/`, and its move there (#3323): over `promoted-dataset.ts`'s world
 * (real SQLite with every migration, an S3 stand-in that keeps bytes, versions, locks, checksums and the
 * bucket policy, a local GitHub over a real bare repository), driven through the Worker's own router with its
 * real authentication.
 *
 * NO FILE OF IT IS EVER PUBLIC is checked after EVERY request the Worker makes, not at the end of a call: see
 * {@link MovingWorld.exposed}. A test that publishes the dataset, or plants an exposure, says so.
 *
 * Two hours are not waited for: {@link MovingWorld.later} moves the record's times back.
 *
 * The queue of the lanes (ADR 0195) is not bound unless a test says so ({@link MovingWorld.bound}); then it delivers
 * when the test says so (`driven-queue.ts`).
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import type {
  StorageMigrationRefusal,
  StorageMigrationResponse,
} from "../../../shared/contract/storage-migration.js";
import { annexMarkerKey, migrationRoots } from "../../../shared/storage-location.js";
import worker from "../../src/index";
import {
  type BucketPolicy,
  addPrivateDataset,
  buildPublicAccessPolicy,
  isDatasetPrivate,
} from "../../src/services/bucket-policy";
import type { LaneLimits } from "../../src/services/copy-lanes";
import type { CopyLimits } from "../../src/services/promotion-copy";
import { hashApiKey } from "../../src/services/token";
import type { Bindings } from "../../src/types/bindings";
import { realD1 } from "./d1";
import { type DrivenQueue, drivenQueue } from "./driven-queue";
import { markDatasetScreensClean } from "./identifier-screen";
import {
  BUCKET,
  DAY,
  type PromotedWorld,
  UUID,
  startPromotedWorld,
  text,
} from "./promoted-dataset";
import { anonymousMayRead } from "./s3-manifest-standin";

export const API_KEY = "moving-admin-key-0123456789abcdef0123456789abcdef01";

export interface Answer {
  status: number;
  body: Partial<StorageMigrationResponse> &
    Partial<StorageMigrationRefusal> &
    Record<string, unknown>;
}

export interface MovingWorld extends PromotedWorld {
  /** Keys under the public root of a dataset watched for it that a stranger could read, at any moment. */
  readonly exposed: string[];
  /** Stop holding files of `id` against {@link exposed}: it is being published. */
  mayBePublic(id: string): void;
  /**
   * A private dataset at `<id>/` with `files` (paths under its root), its own policy entry, its marker and its
   * git-annex branch. Returns its two roots.
   */
  legacy(
    id: string,
    files: Record<string, Uint8Array>,
    row?: Record<string, unknown>,
  ): {
    old: string;
    moved: string;
  };
  call(
    method: string,
    path: string,
    body?: unknown,
    opts?: { headers?: Record<string, string>; env?: Partial<Bindings> },
  ): Promise<Answer>;
  /** One call of the move, as the CLI makes it. */
  move(id: string, body?: Record<string, unknown>): Promise<Answer>;
  /** Execute until the answer is not `more`; the last one, and how many calls it took. */
  through(id: string, body?: Record<string, unknown>): Promise<{ last: Answer; calls: number }>;
  /** Execute and wait, from wherever it stands, until `until` says so. */
  drive(id: string, until: (answer: Answer) => boolean): Promise<Answer>;
  /** So much time passes for the dataset's move. */
  later(id: string, hours: number): void;
  policy(): BucketPolicy;
  hasEntry(id: string): boolean;
  /** Replace the policy with one that lacks the dataset's entry, as another writer's stale write would. */
  loseEntry(id: string): void;
  where(id: string): { storage_location: string; visibility: string };
  moveRecord(id: string): Record<string, string | number | null>;
  audits(id: string): string[];
  /** The keys that have a current object under a prefix. */
  live(prefix: string): string[];
  /** The identifier screen of its request is clear for what is on `main` now. */
  screensClean(id: string): void;
  /** Run `fn` right before the nth call of `op` from now on is handled. */
  next(op: Parameters<PromotedWorld["s3"]["beforeOp"]>[0], fn: () => void, nth?: number): void;
  limits: Partial<CopyLimits> & { lanes?: Partial<LaneLimits> };
  /** While true, the queue of the lanes is bound. */
  bound: boolean;
  queue: DrivenQueue;
  /** Stands before the database when it is set. */
  d1: ((real: D1Database) => D1Database) | null;
  /** The bindings as they are now, with {@link limits}: what a call and a delivery get. */
  bindings(extra?: Partial<Bindings>): Bindings;
  /** Hand a request to the Worker, as the address of the API would. */
  handle(request: Request, extra?: Partial<Bindings>): Promise<Response>;
  /** The run of a dataset's lanes, and the lanes. */
  run(id: string): Record<string, string | number | null> | null;
  lanes(id: string): Array<Record<string, string | number | null>>;
}

/** What a stranger reads, by the policy as it is stored. */
const readable = (w: PromotedWorld, key: string) => anonymousMayRead(w.s3.bucketPolicy(), key);

export async function startMovingWorld(): Promise<MovingWorld> {
  const base = startPromotedWorld();
  const watched = new Set<string>();
  const exposed: string[] = [];
  const { db, s3, origins } = base;
  // A decade of others around, so that a rewrite has something to lose.
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111", "nm000222"]));

  const outer = globalThis.fetch;
  const live = (prefix: string) => s3.keys(BUCKET, prefix).filter((key) => s3.current(BUCKET, key));
  const look = () => {
    for (const id of watched) {
      for (const key of live(migrationRoots(id).source)) {
        if (readable(base, key)) exposed.push(key);
      }
      for (const key of live(migrationRoots(id).destination)) {
        if (readable(base, key)) exposed.push(key);
      }
    }
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await outer(input, init);
    look();
    return response;
  }) as typeof fetch;

  const { id: adminId } = db.query("SELECT id FROM users WHERE username = 'cleanup'").get() as {
    id: number;
  };
  db.run("UPDATE users SET given_name = 'Mo', family_name = 'Ving' WHERE id = ?", [adminId]);
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    adminId,
    await hashApiKey(API_KEY),
    API_KEY.slice(0, 8),
  );

  function sh(cwd: string, ...cmd: string[]): string {
    const r = Bun.spawnSync(cmd, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: origins,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.org",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.org",
      },
    });
    if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  }

  const background: Promise<unknown>[] = [];
  const world: MovingWorld = {
    ...base,
    get annexBranchAway() {
      return base.annexBranchAway;
    },
    set annexBranchAway(away: boolean) {
      base.annexBranchAway = away;
    },
    exposed,
    limits: {},
    bound: false,
    queue: drivenQueue(),
    d1: null,
    bindings: (extra = {}) =>
      base.env({
        PROMOTION_TEST_LIMITS: JSON.stringify(world.limits),
        ...(world.d1 ? { DB: world.d1(realD1(db)) } : {}),
        ...(world.bound ? { COPY_LANES: world.queue.queue } : {}),
        ...extra,
      }),
    handle: async (request, extra) =>
      worker.fetch(request, world.bindings(extra), {
        waitUntil: (p: Promise<unknown>) => background.push(p.catch(() => {})),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext),
    run: (id) => db.query("SELECT * FROM copy_runs WHERE dataset_id = ?").get(id) as never,
    lanes: (id) =>
      db.query("SELECT * FROM copy_lanes WHERE dataset_id = ? ORDER BY lane").all(id) as never,
    mayBePublic: (id) => void watched.delete(id),
    legacy(id, files, row = {}) {
      const { source, destination } = migrationRoots(id);
      const bare = join(origins, `${id}.git`);
      sh(origins, "git", "init", "-q", "--bare", "-b", "main", bare);
      const tree = sh(bare, "git", "hash-object", "-w", "-t", "tree", "/dev/null");
      const first = sh(bare, "git", "commit-tree", tree, "-m", "x");
      sh(bare, "git", "update-ref", "refs/heads/main", first);
      const work = join(origins, `first-${id}`);
      sh(origins, "git", "init", "-q", "-b", "git-annex", work);
      Bun.spawnSync(["sh", "-c", 'cat > "$0"', join(work, "remote.log")], {
        stdin: text(
          `${UUID} autoenable=true bucket=${BUCKET} encryption=none fileprefix=${source}objects/ name=nemar-s3 type=S3 timestamp=1780000000s\n`,
        ),
      });
      sh(work, "git", "add", "-A");
      sh(work, "git", "commit", "-qm", "update");
      sh(work, "git", "push", "-q", bare, "git-annex");
      rmSync(work, { recursive: true, force: true });

      const columns: Record<string, unknown> = {
        dataset_id: id,
        name: "Moving",
        owner_user_id: adminId,
        github_repo: `nemarDatasets/${id}`,
        visibility: "private",
        license_tier: "unknown",
        archive_status: "ready",
        archive_size: 3,
        created_at: "2026-01-01 00:00:00",
        ...row,
      };
      db.query(
        `INSERT INTO datasets (${Object.keys(columns).join(", ")}) VALUES (${Object.keys(columns)
          .map(() => "?")
          .join(", ")})`,
      ).run(...(Object.values(columns) as string[]));
      db.query(
        `INSERT INTO publication_requests (dataset_id, status, requested_by, requested_at, steps_completed)
         VALUES (?, 'requested', ?, datetime('now'), '[]')`,
      ).run(id, adminId);
      s3.setBucketPolicy(addPrivateDataset(world.policy(), BUCKET, id));
      s3.putObject(BUCKET, annexMarkerKey(source), text(UUID));
      for (const [path, data] of Object.entries(files)) {
        s3.putObject(BUCKET, `${source}${path}`, data);
      }
      for (const key of live(source)) base.date(key, Date.now() - 20 * DAY);
      watched.add(id);
      return { old: source, moved: destination };
    },
    async call(method, path, body, opts = {}) {
      const response = await world.handle(
        new Request(`https://api.nemar.org${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${API_KEY}`,
            "Content-Type": "application/json",
            "X-CLI-Version": "0.10.80",
            ...opts.headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        opts.env,
      );
      const answer = { status: response.status, body: (await response.json()) as Answer["body"] };
      look();
      return answer;
    },
    move: (id, body = {}) =>
      world.call("POST", `/admin/storage/migrations/${id}`, {
        action: "move",
        execute: true,
        confirm: id,
        ...body,
      }),
    async through(id, body = {}) {
      let continuation: string | undefined;
      for (let calls = 1; calls <= 200; calls++) {
        const last = await world.move(id, { ...body, ...(continuation ? { continuation } : {}) });
        if (last.body.state !== "more") return { last, calls };
        continuation = last.body.continuation ?? undefined;
      }
      throw new Error("it did not end");
    },
    async drive(id, until) {
      for (let i = 0; i < 20; i++) {
        const { last } = await world.through(id);
        if (until(last)) return last;
        if (last.body.state !== "waiting") throw new Error(JSON.stringify(last));
        world.later(id, 8);
      }
      throw new Error("it never was");
    },
    later(id, hours) {
      const back = (column: string) => `${column} = datetime(${column}, '-${hours * 60} minutes')`;
      db.query(
        `UPDATE dataset_migrations SET ${back("started_at")}, ${back("migrated_at")}, ${back("returning_at")} WHERE dataset_id = ?`,
      ).run(id);
    },
    policy: () => JSON.parse(s3.bucketPolicy() as string) as BucketPolicy,
    hasEntry: (id) => isDatasetPrivate(world.policy(), BUCKET, id),
    loseEntry(id) {
      const policy = world.policy();
      const arn = `arn:aws:s3:::${BUCKET}/${id}/*`;
      const statement = policy.Statement[0] as { NotResource: string[] };
      if (!statement.NotResource.includes(arn)) throw new Error("it has no entry to lose");
      statement.NotResource = statement.NotResource.filter((entry) => entry !== arn);
      s3.setBucketPolicy(policy);
    },
    where: (id) =>
      db
        .query("SELECT storage_location, visibility FROM datasets WHERE dataset_id = ?")
        .get(id) as {
        storage_location: string;
        visibility: string;
      },
    moveRecord: (id) =>
      db.query("SELECT * FROM dataset_migrations WHERE dataset_id = ?").get(id) as Record<
        string,
        string | number | null
      >,
    audits: (id) =>
      (
        db
          .query(
            "SELECT action FROM audit_log WHERE resource_id = ? AND action LIKE 'storage.migration.%' ORDER BY id",
          )
          .all(id) as Array<{ action: string }>
      ).map(({ action }) => action.slice("storage.migration.".length)),
    live,
    screensClean: (id) =>
      markDatasetScreensClean(db, id, sh(join(origins, `${id}.git`), "git", "rev-parse", "main")),
    next: (op, fn, nth = 1) => s3.beforeOp(op, fn, s3.opCount(op) + nth),
    stop() {
      globalThis.fetch = outer;
      base.stop();
    },
  };
  return world;
}
