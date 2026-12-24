/**
 * POST /datasets against a full or failing bucket policy (#2497).
 *
 * In production the public-by-default policy reached 20,431 of AWS's 20,480
 * bytes, so every create claimed an id, created a GitHub repository, and only
 * then failed to carve the new prefix out of public access, leaving an empty
 * D1 row and an empty repository behind. This file drives the real route end
 * to end and asserts on what the stand-ins actually received and what D1
 * actually holds:
 *
 *  - a policy with no headroom is refused with 503 BEFORE any id is claimed
 *    or any repository is created;
 *  - a carve-out write that fails after the repository exists rolls the
 *    create back (repository deleted, permission and row removed) and never
 *    hands out an upload URL;
 *  - the control: a write that succeeds lands the carve-out, compacted;
 *  - making a dataset public is refused, with nothing changed, when the policy
 *    has no room to take it back.
 *
 * Real engine: bun:sqlite behind realD1, real auth middleware, real Hono
 * dispatch. S3 is the local stand-in reached through S3_ENDPOINT_URL (fenced to
 * non-production by testS3EndpointOverride); GitHub is a local Bun.serve
 * reached through NEMAR_GITHUB_API_URL. Nothing reaches the network.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { Hono } from "hono";
import { datasetRoutes } from "../src/routes/datasets";
import {
  type BucketPolicy,
  MAX_BUCKET_POLICY_BYTES,
  PUBLIC_ACCESS_SID,
  areDerivativesClosed,
  buildPublicAccessPolicy,
  isDatasetPrivate,
  isDerivativesPrivate,
  listDerivativeCarveOuts,
  policyByteSize,
  prefixArn,
  removePrivateDataset,
  withExactDerivativeCarveOuts,
} from "../src/services/bucket-policy";
import { hashApiKey } from "../src/services/token";
import { applyDatasetVisibility } from "../src/services/visibility";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, type SentMail, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const BUCKET = "nemar";
const API_KEY = "policyrollback-key-0123456789abcdef0123456789abcd";
const PAT = "ghp_standin_only_never_real";
const ADMIN_EMAIL = "policy-admin@example.org";
const ADMIN_KEY = "policyadmin-key-0123456789abcdef0123456789abcdef00";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let s3: S3ManifestStandin;
let github: Server;
let githubLog: { method: string; path: string }[];
let githubDeleteStatus: number;
/** What the stand-in repository is; the visibility writes change it. */
let repoPrivate: boolean;
/** Run when GitHub is told to change a repository's visibility. */
let onRepoVisibility: (toPrivate: boolean) => void;
let userId: number;

function startGithubStandin(): Server {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      githubLog.push({ method: req.method, path: url.pathname });
      const create = /^\/orgs\/nemarDatasets\/repos$/.exec(url.pathname);
      if (create && req.method === "POST") {
        const body = (await req.json()) as { name: string };
        return Response.json(
          {
            name: body.name,
            full_name: `nemarDatasets/${body.name}`,
            html_url: `https://github.invalid/nemarDatasets/${body.name}`,
            clone_url: `https://github.invalid/nemarDatasets/${body.name}.git`,
            ssh_url: `git@github.invalid:nemarDatasets/${body.name}.git`,
            private: true,
          },
          { status: 201 },
        );
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/repos/nemarDatasets/")) {
        return new Response(githubDeleteStatus === 204 ? null : "forbidden", {
          status: githubDeleteStatus,
        });
      }
      if (/^\/repos\/nemarDatasets\/[^/]+$/.test(url.pathname)) {
        if (req.method === "PATCH") {
          const change = (await req.json()) as { private?: boolean };
          if (typeof change.private === "boolean") {
            repoPrivate = change.private;
            onRepoVisibility(change.private);
          }
        }
        return Response.json({ private: repoPrivate, default_branch: "main" });
      }
      return Response.json({}, { status: 201 });
    },
  });
}

async function seedUser(): Promise<void> {
  db.run(
    `INSERT INTO users (username, email, password_hash, github_username, status, role,
                        signup_source, email_verified, service_access, sandbox_completed)
     VALUES ('policyrollback', 'policyrollback@example.org', 'x', 'policyrollback-gh',
             'approved', 'member', 'cli', 1, 1, 1)`,
  );
  const row = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'policyrollback'")
    .get();
  if (!row) throw new Error("seed failed");
  userId = row.id;
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('policyadmin', ?, 'x', 'approved', 'admin', 1)`,
    [ADMIN_EMAIL],
  );
  const admin = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'policyadmin'")
    .get();
  if (!admin) throw new Error("seed admin failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    admin.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    row.id,
    await hashApiKey(API_KEY),
    API_KEY.slice(0, 8),
  );
}

/** Admin mail is opted in only inside `withMailCapture`, so nothing can reach a mail provider. */
let notify = false;

function env(): Bindings {
  const mail = notify
    ? {
        DEV_ADMIN_NOTIFICATIONS: "1",
        DEV_EMAIL_ALLOWLIST: ADMIN_EMAIL,
        EMAIL: CAPTURE_EMAIL,
        FROM_EMAIL: "NEMAR <noreply@nemar.org>",
      }
    : {};
  return {
    ...mail,
    DB: realD1(db),
    ENVIRONMENT: "test",
    SANDBOX_ID_FLOOR: "90001",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: s3.url,
    GITHUB_ADMIN_PAT: PAT,
  } as Bindings;
}

function create(
  files: Array<{ path: string; size: number; type: string }> = [
    { path: "sub-01/eeg/sub-01_task-rest_eeg.set", size: 10, type: "data" },
  ],
): Promise<Response> {
  return app.request(
    "/datasets",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        "X-CLI-Version": "99.0.0",
      },
      body: JSON.stringify({
        name: "Policy Rollback Fixture",
        files,
      }),
    },
    env(),
  );
}

/** A policy whose carve-out is `n` explicit ids that never share a decade. */
function sparsePolicy(n: number): BucketPolicy {
  const ids = Array.from({ length: n }, (_, i) => `nm${String(i * 10).padStart(6, "0")}`);
  return buildPublicAccessPolicy(BUCKET, ids);
}

/** The smallest sparse policy with no room for one more carve-out. */
function policyAtCap(): BucketPolicy {
  let n = 1;
  while (JSON.stringify(sparsePolicy(n + 1)).length <= MAX_BUCKET_POLICY_BYTES) n++;
  return sparsePolicy(n);
}

function datasetRows(): number {
  return (
    db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM datasets WHERE is_sandbox = 1").get()
      ?.n ?? -1
  );
}

function permissionRows(): number {
  return (
    db
      .query<{ n: number }, [number]>(
        "SELECT COUNT(*) AS n FROM user_s3_permissions WHERE user_id = ?",
      )
      .get(userId)?.n ?? -1
  );
}

beforeEach(async () => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", datasetRoutes);
  await seedUser();
  s3 = startS3ManifestStandin();
  githubLog = [];
  githubDeleteStatus = 204;
  repoPrivate = true;
  onRepoVisibility = () => {};
  notify = false;
  github = startGithubStandin();
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
});

afterEach(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop(true);
  s3.stop();
});

describe("POST /datasets: bucket-policy headroom (#2497)", () => {
  test("a full policy is refused with 503 before any id is claimed or repo created", async () => {
    s3.setBucketPolicy(policyAtCap());
    const res = await create();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("Storage policy full, administrators notified");
    expect(datasetRows()).toBe(0);
    expect(githubLog).toEqual([]);
    expect(s3.log.some((r) => r.method === "PUT")).toBe(false);
  });

  test("exact derivative entries that fit, but not beside one more id, do not refuse a create: it writes the closed entry", async () => {
    // Five public datasets whose tier keeps their derivatives private (ADR 0145,
    // amendment of 2026-12-10), each with its exact entry on the live policy.
    const derivatives = ["on000001", "on000002", "on000003", "on000004", "on000005"];
    for (const id of derivatives) {
      db.query(
        `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, license_tier)
         VALUES (?, 'Public ND Fixture', ?, ?, 0, 'public', 'noderiv')`,
      ).run(id, userId, `nemarDatasets/${id}`);
    }
    let n = 1;
    const withOneMore = (k: number) =>
      buildPublicAccessPolicy(BUCKET, [
        ...Array.from({ length: k }, (_, i) => `nm${String(i * 10).padStart(6, "0")}`),
        "xx099998",
      ]);
    while (
      policyByteSize(withExactDerivativeCarveOuts(withOneMore(n), BUCKET, derivatives)) <=
      MAX_BUCKET_POLICY_BYTES
    ) {
      n++;
    }
    const live = withExactDerivativeCarveOuts(sparsePolicy(n), BUCKET, derivatives);
    expect(policyByteSize(live)).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
    expect(listDerivativeCarveOuts(live, BUCKET)).toEqual(derivatives);
    s3.setBucketPolicy(live);

    const res = await create();
    expect(res.status).toBeLessThan(300);
    const id = ((await res.json()) as { dataset?: { dataset_id?: string } }).dataset?.dataset_id;
    const written = s3.getBucketPolicy() as BucketPolicy;
    expect(isDatasetPrivate(written, BUCKET, id as string)).toBe(true);
    expect(areDerivativesClosed(written, BUCKET)).toBe(true);
    for (const d of derivatives) expect(isDerivativesPrivate(written, BUCKET, d)).toBe(true);
    expect(policyByteSize(written)).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
    expect(datasetRows()).toBe(1);
  });
});

describe("POST /datasets: a failed carve-out rolls the create back (#2497)", () => {
  test("repository deleted, permission and row removed, no upload URL", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    s3.setPolicyPutStatus(500);
    const res = await create();
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error?: string;
      dataset_id?: string;
      rolled_back?: boolean;
      upload_urls?: unknown;
    };
    expect(body.error).toBe("Failed to secure dataset storage");
    expect(body.rolled_back).toBe(true);
    expect(body.upload_urls).toBeUndefined();
    const id = body.dataset_id;
    expect(id).toMatch(/^xx\d{6}$/);
    // The repository was created, then deleted.
    expect(githubLog).toContainEqual({ method: "POST", path: "/orgs/nemarDatasets/repos" });
    expect(githubLog).toContainEqual({ method: "DELETE", path: `/repos/nemarDatasets/${id}` });
    // Nothing is left in D1.
    expect(datasetRows()).toBe(0);
    expect(permissionRows()).toBe(0);
  });

  test("a repository that cannot be deleted keeps its row, named, and the permission still goes", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    s3.setPolicyPutStatus(500);
    githubDeleteStatus = 403;
    const res = await create();
    expect(res.status).toBe(500);
    const body = (await res.json()) as { dataset_id?: string; rolled_back?: boolean };
    expect(body.rolled_back).toBe(false);
    const row = db
      .query<{ github_repo: string }, [string]>(
        "SELECT github_repo FROM datasets WHERE dataset_id = ?",
      )
      .get(body.dataset_id as string);
    expect(row?.github_repo).toBe(`nemarDatasets/${body.dataset_id}`);
    expect(permissionRows()).toBe(0);
  });

  test("control: a carve-out that lands keeps the dataset and writes it private", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    const res = await create();
    const body = (await res.json()) as { dataset?: { dataset_id?: string } };
    const id = body.dataset?.dataset_id;
    expect(res.status).toBeLessThan(300);
    expect(id).toMatch(/^xx\d{6}$/);
    const written = s3.getBucketPolicy() as BucketPolicy;
    expect(isDatasetPrivate(written, BUCKET, id as string)).toBe(true);
    expect(isDatasetPrivate(written, BUCKET, "nm000111")).toBe(true);
    const stmt = written.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID);
    expect(stmt?.NotResource).toContain(prefixArn(BUCKET, id as string));
    expect(githubLog.some((r) => r.method === "DELETE")).toBe(false);
    expect(datasetRows()).toBe(1);
    expect(permissionRows()).toBe(1);
  });
});

/** Run `fn` with admin mail opted in and captured by the recording EMAIL binding. */
async function withAdminMail(fn: (calls: SentMail[]) => Promise<void>): Promise<void> {
  notify = true;
  try {
    await withMailCapture(fn);
  } finally {
    notify = false;
  }
}

function adminSubjects(calls: SentMail[]): string[] {
  return sendsTo(calls, ADMIN_EMAIL).map((m) => m.subject);
}

describe("POST /datasets: a failed S3 permission rolls the create back (#2497)", () => {
  test("repository deleted and row removed when the permission INSERT fails", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    // Real engine fault: the permission INSERT itself aborts.
    db.run(
      "CREATE TRIGGER fail_perm BEFORE INSERT ON user_s3_permissions BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const res = await create();
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error?: string;
      dataset_id?: string;
      rolled_back?: boolean;
      upload_urls?: unknown;
    };
    expect(body.error).toBe("Failed to configure S3 access for dataset");
    expect(body.rolled_back).toBe(true);
    expect(body.upload_urls).toBeUndefined();
    expect(githubLog).toContainEqual({
      method: "DELETE",
      path: `/repos/nemarDatasets/${body.dataset_id}`,
    });
    expect(datasetRows()).toBe(0);
    expect(s3.log.some((r) => r.method === "PUT")).toBe(false);
  });
});

describe("POST /datasets: an upload-URL failure after the carve-out rolls back (#2497)", () => {
  test("repository deleted, permission and row removed, no upload URL", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    const res = await create([{ path: "../escape.set", size: 10, type: "data" }]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      dataset_id?: string;
      rolled_back?: boolean;
      upload_urls?: unknown;
    };
    expect(body.rolled_back).toBe(true);
    expect(body.upload_urls).toBeUndefined();
    expect(githubLog).toContainEqual({
      method: "DELETE",
      path: `/repos/nemarDatasets/${body.dataset_id}`,
    });
    expect(datasetRows()).toBe(0);
    expect(permissionRows()).toBe(0);
    // The carve-out landed before the failure and stays (harmless, ADR 0145).
    expect(
      isDatasetPrivate(s3.getBucketPolicy() as BucketPolicy, BUCKET, body.dataset_id as string),
    ).toBe(true);
  });
});

describe("POST /datasets: admin alerts (#2497)", () => {
  test("a full policy mails the admins once a day, however many creates are refused", async () => {
    s3.setBucketPolicy(policyAtCap());
    await withAdminMail(async (calls) => {
      expect((await create()).status).toBe(503);
      expect((await create()).status).toBe(503);
      expect(adminSubjects(calls)).toEqual([
        "[NEMAR] ALERT: bucket policy full, dataset creation refused",
      ]);
    });
    const stamps = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'storage_policy_alert' AND resource_id = 'full'",
      )
      .get();
    expect(stamps?.n).toBe(1);
  });

  test("an incomplete rollback logs its tag and mails the admins, naming what was left", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    s3.setPolicyPutStatus(500);
    githubDeleteStatus = 403;
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
      realError(...args);
    };
    try {
      await withAdminMail(async (calls) => {
        const res = await create();
        const body = (await res.json()) as { dataset_id?: string; rolled_back?: boolean };
        expect(body.rolled_back).toBe(false);
        const mails = sendsTo(calls, ADMIN_EMAIL);
        expect(mails.map((m) => m.subject)).toEqual([
          `[NEMAR] ALERT: incomplete rollback of ${body.dataset_id}`,
        ]);
        expect(mails[0]?.html).toContain("github_repository");
        expect(
          errors.some(
            (e) =>
              e.startsWith("[datasets:rollback-incomplete]") &&
              e.includes(body.dataset_id as string),
          ),
        ).toBe(true);
      });
    } finally {
      console.error = realError;
    }
  });

  test("a carve-out written above 80% of the cap mails the near-cap alert", async () => {
    // Just above 80%, with room for more.
    let n = 1;
    while (JSON.stringify(sparsePolicy(n)).length <= MAX_BUCKET_POLICY_BYTES * 0.81) n++;
    s3.setBucketPolicy(sparsePolicy(n));
    await withAdminMail(async (calls) => {
      const res = await create();
      expect(res.status).toBeLessThan(300);
      expect(adminSubjects(calls)).toEqual(["[NEMAR] Bucket policy above 80% of its size cap"]);
    });
  });

  test("below 80% nothing is mailed", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    await withAdminMail(async (calls) => {
      expect((await create()).status).toBeLessThan(300);
      expect(adminSubjects(calls)).toEqual([]);
    });
  });
});

/**
 * A policy that carves out `id` and is just OVER the cap, as a concurrent
 * growth (or a hand edit) can leave it: removing `id` fits, adding it back
 * does not.
 */
function overCapWith(id: string): BucketPolicy {
  const pad: string[] = [];
  const build = () => buildPublicAccessPolicy(BUCKET, [id, ...pad]);
  while (JSON.stringify(build()).length <= MAX_BUCKET_POLICY_BYTES) {
    pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
  }
  return build();
}

describe("a make-private refused at the cap fails closed and alerts (#2497)", () => {
  test("publish revert: the carve-out cannot be restored, s3_reverted is false, admins are mailed", async () => {
    const id = "nm000280";
    // An attribution license, so publishing writes no derivative carve-out
    // (ADR 0145, amendment of 2026-12-10) and fits with one entry fewer.
    db.query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status, license_tier)
       VALUES (?, 'Revert Fixture', ?, ?, 0, 'private', 'active', 'attribution')`,
    ).run(id, userId, `nemarDatasets/${id}`);
    const policy = overCapWith(id);
    // Publishing fits (one entry fewer); the revert's re-add does not.
    expect(policyByteSize(removePrivateDataset(policy, BUCKET, id))).toBeLessThanOrEqual(
      MAX_BUCKET_POLICY_BYTES,
    );
    // The policy grows after the check that the publication could be taken back.
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, [id]));
    onRepoVisibility = (toPrivate) => {
      if (!toPrivate) s3.setBucketPolicy(policy);
    };
    db.run(
      "CREATE TRIGGER fail_publish BEFORE UPDATE OF visibility ON datasets BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    await withAdminMail(async (calls) => {
      const res = await app.request(
        `/datasets/${id}/publish`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${ADMIN_KEY}`, "X-CLI-Version": "99.0.0" },
        },
        env(),
      );
      expect(res.status).toBe(500);
      const body = (await res.json()) as { s3_reverted?: boolean };
      expect(body.s3_reverted).toBe(false);
      expect(adminSubjects(calls)).toContain(
        "[NEMAR] ALERT: bucket policy full, dataset creation refused",
      );
    });
  });

  test("resume: an over-cap carve-out issues no upload URL and mails the admins", async () => {
    // An incomplete dataset of this user, so POST /datasets resumes it.
    db.query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility)
       VALUES ('xx090500', 'Policy Rollback Fixture', ?, 'nemarDatasets/xx090500', 1, 'private')`,
    ).run(userId);
    s3.setBucketPolicy(overCapWith("on999990"));
    await withAdminMail(async (calls) => {
      const res = await create();
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error?: string; upload_urls?: unknown };
      expect(body.error).toBe("Failed to secure dataset storage");
      expect(body.upload_urls).toBeUndefined();
      expect(s3.log.some((r) => r.method === "PUT")).toBe(false);
      expect(adminSubjects(calls)).toEqual([
        "[NEMAR] ALERT: bucket policy full, dataset creation refused",
      ]);
    });
  });
});

describe("a publication that could not be taken back is refused (#3318)", () => {
  const ID = "nm000280";
  const STATIC_ENTRY = prefixArn(BUCKET, "prepublish");

  /**
   * A policy from before the `prepublish/*` entry, with an entry for `ID` and exactly `free` bytes left. The
   * last bytes are an entry of no dataset, which every rewrite keeps as it is.
   */
  function oldPolicyWithFree(free: number): BucketPolicy {
    const build = (k: number, tail: number): BucketPolicy => {
      const built = buildPublicAccessPolicy(BUCKET, [
        ID,
        ...Array.from({ length: k }, (_, i) => `on${String(i * 10).padStart(6, "0")}`),
      ]);
      const stmt = built.Statement[0] as { NotResource: string[] };
      stmt.NotResource = stmt.NotResource.filter((arn) => arn !== STATIC_ENTRY);
      stmt.NotResource.push(prefixArn(BUCKET, `filler-${"z".repeat(tail)}`));
      return built;
    };
    const target = MAX_BUCKET_POLICY_BYTES - free;
    let k = 1;
    while (policyByteSize(build(k + 1, 0)) <= target) k++;
    const built = build(k, target - policyByteSize(build(k, 0)));
    expect(policyByteSize(built)).toBe(target);
    expect(isDatasetPrivate(built, BUCKET, ID)).toBe(true);
    return built;
  }

  function seed(tier: string): void {
    db.query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status, license_tier)
       VALUES (?, 'Undo Fixture', ?, ?, 0, 'private', 'active', ?)`,
    ).run(ID, userId, `nemarDatasets/${ID}`, tier);
  }

  const failDatabase = () =>
    db.run(
      "CREATE TRIGGER fail_publish BEFORE UPDATE OF visibility ON datasets BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
  const visibility = () =>
    db.query("SELECT visibility FROM datasets WHERE dataset_id = ?").get(ID) as object;
  const visibilityWrites = () =>
    githubLog.filter((r) => r.method === "PATCH" && r.path === `/repos/nemarDatasets/${ID}`);
  const policyWrites = () => s3.log.filter((r) => r.method === "PUT").length;

  interface Outcome {
    ok: boolean;
    /** Whether the answer says that everything was put back. */
    undone: boolean;
    answer: unknown;
  }
  /** Both paths that write the policy before the row: the direct publish, and what a restore runs. */
  const PATHS: Array<[string, () => Promise<Outcome>]> = [
    [
      "direct publish",
      async () => {
        const res = await app.request(
          `/datasets/${ID}/publish`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${ADMIN_KEY}`, "X-CLI-Version": "99.0.0" },
          },
          env(),
        );
        const body = (await res.json()) as Record<string, unknown>;
        return {
          ok: res.status === 200,
          undone: body.github_reverted === true && body.s3_reverted === true,
          answer: { status: res.status, ...body },
        };
      },
    ],
    [
      "visibility service",
      async () => {
        const result = await applyDatasetVisibility(env(), ID, "public");
        return {
          ok: result.ok,
          undone: !result.ok && result.stage === "db" && result.githubReverted && result.s3Reverted,
          answer: result,
        };
      },
    ],
  ];
  const REFUSED: Record<string, Record<string, unknown>> = {
    "direct publish": { status: 409, code: "bucket_policy_full", dataset_id: ID },
    "visibility service": { ok: false, stage: "s3", githubReverted: true },
  };

  /** The least room each tier can be published with. */
  const ROOM: Array<[number, string]> = [
    [34, "attribution"],
    [45, "unknown"],
  ];

  async function expectRefusedUntouched(publish: () => Promise<Outcome>): Promise<Outcome> {
    const before = s3.getBucketPolicy();
    const outcome = await publish();
    expect(outcome.ok).toBe(false);
    expect(visibilityWrites()).toEqual([]);
    expect(repoPrivate).toBe(true);
    expect(policyWrites()).toBe(0);
    expect(s3.getBucketPolicy()).toEqual(before);
    expect(visibility()).toEqual({ visibility: "private" });
    expect(db.query("SELECT * FROM direct_publications").all()).toEqual([]);
    return outcome;
  }

  describe.each(PATHS)("%s", (path, publish) => {
    // The publication itself takes an entry out and adds the 34 bytes of `prepublish/*`, so it needs 2.
    test.each([
      [1, "attribution"],
      [2, "attribution"],
      [33, "attribution"],
      [33, "unknown"],
      [44, "unknown"],
    ])(
      "%i bytes free, tier %s: it or its undo does not fit, and nothing is changed",
      async (free, tier) => {
        seed(tier);
        const live = oldPolicyWithFree(free);
        if (tier === "attribution" && free >= 2) {
          expect(policyByteSize(removePrivateDataset(live, BUCKET, ID))).toBeLessThanOrEqual(
            MAX_BUCKET_POLICY_BYTES,
          );
        }
        s3.setBucketPolicy(live);
        await withAdminMail(async (calls) => {
          const { answer } = await expectRefusedUntouched(publish);
          expect(answer).toMatchObject(REFUSED[path] as object);
          expect(JSON.stringify(answer)).toContain(
            `${MAX_BUCKET_POLICY_BYTES + (tier === "unknown" ? 45 : 34) - free} of 20480`,
          );
          const mails = sendsTo(calls, ADMIN_EMAIL);
          expect(mails.map((m) => m.subject)).toEqual([
            "[NEMAR] ALERT: bucket policy full, direct publish or restore refused",
          ]);
          expect(mails[0]?.html).toContain("The bucket policy was not written");
          expect(mails[0]?.html).toContain("run the same command again");
          // The daily mail about refused creations is another one, and still goes out.
          s3.setBucketPolicy(policyAtCap());
          expect((await create()).status).toBe(503);
          expect(adminSubjects(calls)).toContain(
            "[NEMAR] ALERT: bucket policy full, dataset creation refused",
          );
        });
      },
    );

    // One whose derivatives stay private gets the closed derivative entry in place of its own, 11 bytes
    // more: there the publication, not its undo, is the larger write.
    test.each(ROOM)("%i bytes free, tier %s: published", async (free, tier) => {
      seed(tier);
      s3.setBucketPolicy(oldPolicyWithFree(free));
      const { ok, answer } = await publish();
      expect(ok, JSON.stringify(answer)).toBe(true);
      expect(visibility()).toEqual({ visibility: "public" });
      expect(repoPrivate).toBe(false);
      expect(isDatasetPrivate(s3.getBucketPolicy() as BucketPolicy, BUCKET, ID)).toBe(false);
    });

    test.each(ROOM)(
      "%i bytes free, tier %s, and the database fails: all of it is undone",
      async (free, tier) => {
        seed(tier);
        s3.setBucketPolicy(oldPolicyWithFree(free));
        failDatabase();
        const { undone, answer } = await publish();
        expect(undone, JSON.stringify(answer)).toBe(true);
        expect(visibilityWrites()).toHaveLength(2);
        expect(repoPrivate).toBe(true);
        expect(visibility()).toEqual({ visibility: "private" });
        const after = s3.getBucketPolicy() as BucketPolicy;
        expect(isDatasetPrivate(after, BUCKET, ID)).toBe(true);
        expect(policyByteSize(after)).toBe(MAX_BUCKET_POLICY_BYTES - free + 34);
      },
    );

    test("the policy filled up after the check: the same mail, and the repository is put back", async () => {
      seed("attribution");
      s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, [ID]));
      const full = oldPolicyWithFree(1);
      onRepoVisibility = (toPrivate) => {
        if (!toPrivate) s3.setBucketPolicy(full);
      };
      await withAdminMail(async (calls) => {
        expect((await publish()).ok).toBe(false);
        expect(adminSubjects(calls)).toEqual([
          "[NEMAR] ALERT: bucket policy full, direct publish or restore refused",
        ]);
      });
      expect(repoPrivate).toBe(true);
      expect(policyWrites()).toBe(0);
      expect(s3.getBucketPolicy()).toEqual(full);
      expect(visibility()).toEqual({ visibility: "private" });
    });

    test("the policy already leaves it out: nothing will be written, so nothing is asked", async () => {
      seed("attribution");
      s3.setBucketPolicy(removePrivateDataset(oldPolicyWithFree(2), BUCKET, ID));
      const { ok, answer } = await publish();
      expect(ok, JSON.stringify(answer)).toBe(true);
      expect(policyWrites()).toBe(0);
      expect(visibility()).toEqual({ visibility: "public" });
    });
  });

  test("taking a dataset offline is not asked it: with its entry there already, a full policy is no matter", async () => {
    seed("attribution");
    db.query("UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?").run(ID);
    s3.setBucketPolicy(oldPolicyWithFree(2));
    const result = await applyDatasetVisibility(env(), ID, "private");
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(visibility()).toEqual({ visibility: "private" });
    expect(policyWrites()).toBe(0);
  });

  test("a policy that cannot be read refuses the direct publish, and nothing is changed", async () => {
    seed("attribution");
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, [ID]));
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : String(input)).searchParams.has("policy")
        ? new Response(null, { status: 500 })
        : real(input, init)) as typeof fetch;
    try {
      const publish = PATHS[0]?.[1] as () => Promise<Outcome>;
      const { answer } = await expectRefusedUntouched(publish);
      expect(answer).toMatchObject({ status: 500, details: expect.stringContaining("HTTP 500") });
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("POST /datasets: a failed final row write rolls back (#2497)", () => {
  test("the github_repo UPDATE aborts: repository deleted, permission and row removed", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, ["nm000111"]));
    db.run(
      "CREATE TRIGGER fail_repo BEFORE UPDATE OF github_repo ON datasets BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const res = await create();
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error?: string;
      dataset_id?: string;
      rolled_back?: boolean;
      upload_urls?: unknown;
    };
    expect(body.error).toBe("Failed to create dataset");
    expect(body.rolled_back).toBe(true);
    expect(body.upload_urls).toBeUndefined();
    expect(githubLog).toContainEqual({
      method: "DELETE",
      path: `/repos/nemarDatasets/${body.dataset_id}`,
    });
    expect(datasetRows()).toBe(0);
    expect(permissionRows()).toBe(0);
  });
});
