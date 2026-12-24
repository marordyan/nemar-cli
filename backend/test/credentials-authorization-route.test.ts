/**
 * Who can obtain S3 credentials, at the HTTP boundary (#308).
 *
 * PR #307 replaced per-user IAM policies with backend-issued STS credentials, so
 * the two credential routes ARE the authorization boundary for dataset bytes:
 * POST /:id/upload-credentials and POST /:id/download-credentials. The live
 * suite (test/iam-removal.test.ts) proves the happy paths against the dev
 * Worker; the refusals it never covered are pinned here against the real
 * routes, where the preconditions can be arranged exactly (a revoked account
 * that still owns a dataset and holds an S3 permission row, a dataset nobody
 * but its owner can read) and nothing needs the dev database seeded just so.
 *
 * Real engine: bun:sqlite behind realD1 with every migration applied, real Hono
 * dispatch through authMiddleware, real hashed tokens. A canned answer refuses
 * the one request to AWS STS, which has no endpoint override, so a request that
 * PASSES authorization fails at that step with the route's own 502; that specific
 * outcome is what "let through" means below. A bare `not 403` would be satisfied
 * by a 401 or a 400, so it is not used. Upload access to a private dataset also
 * needs its entry in the bucket policy, which the local S3 stand-in holds.
 *
 * Also pinned: the shape of the two inline STS policies (services/sts.ts), which
 * is what the credentials can actually do once issued. NOTE for #308's
 * "upload credentials cannot read" item: that is not today's contract. The
 * upload policy deliberately grants GetObject too, because
 * git-annex checks for existing content before it pushes (see the docblock on
 * generateUploadPolicy). What is pinned is the real boundary: the exact
 * action set on each resource of each policy, so one dataset's `objects/`
 * prefix, no delete, and no write on the download policy.
 *
 * What these route tests cannot show: that each route hands generateUploadPolicy
 * or generateDownloadPolicy the REQUESTED dataset to STS, because that call
 * needs AWS and nothing here reaches it. The live test/iam-removal.test.ts
 * covers it (its issued credentials carry the `nm099999/objects` prefix).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { publicStorageRoot, storageRoot } from "../../shared/storage-location";
import { datasetRoutes } from "../src/routes/datasets";
import { buildPublicAccessPolicy } from "../src/services/bucket-policy";
import { generateDownloadPolicy, generateUploadPolicy } from "../src/services/sts";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";
import { withStsRefusal } from "./helpers/sts-refusal";

const CLI_VERSION = "0.9.16";
const DATASET = "nm000281";
const OTHER_DATASET = "nm000282";

const KEYS = {
  owner: "credauth-owner-key-0123456789abcdef0123456789ab",
  stranger: "credauth-stranger-key-0123456789abcdef012345678",
  collaborator: "credauth-collab-key-0123456789abcdef01234567890",
  revoked: "credauth-revoked-key-0123456789abcdef0123456789a",
  pending: "credauth-pending-key-0123456789abcdef0123456789a",
  verified: "credauth-verified-key-0123456789abcdef012345678",
} as const;
type Who = keyof typeof KEYS;

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let s3: S3ManifestStandin;
let stsRequests: URL[];
let originalError: typeof console.error;

beforeEach(() => {
  db = freshDb();
  s3 = startS3ManifestStandin();
  s3.setBucketPolicy(buildPublicAccessPolicy("nemar", [DATASET, OTHER_DATASET]));
  stsRequests = [];
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", datasetRoutes);
  // The "let through" outcomes log the expected STS failure; silence only that.
  originalError = console.error;
  console.error = () => {};
});

afterEach(() => {
  s3.stop();
  console.error = originalError;
});

async function addUser(who: Who, status: string, serviceAccess = 1): Promise<number> {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access, sandbox_completed)
     VALUES (?, ?, 'x', ?, 'member', 1, ?, 1)`,
  ).run(`cred-${who}`, `cred-${who}@example.org`, status, serviceAccess);
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(`cred-${who}`);
  if (!row) throw new Error(`seed: ${who} insert failed`);
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    row.id,
    await hashApiKey(KEYS[who]),
    KEYS[who].slice(0, 8),
  );
  return row.id;
}

function addDataset(datasetId: string, ownerId: number, visibility: "private" | "public"): void {
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Credential Fixture', ?, ?, 0, ?, 'active')`,
  ).run(datasetId, ownerId, `nemarDatasets/${datasetId}`, visibility);
}

function grantS3(userId: number, datasetId: string): void {
  db.query("INSERT INTO user_s3_permissions (user_id, s3_prefix) VALUES (?, ?)").run(
    userId,
    datasetId,
  );
}

function addCollaborator(userId: number, datasetId: string): void {
  db.query(
    "INSERT INTO dataset_collaborators (dataset_id, user_id, access_type) SELECT id, ?, 'invited' FROM datasets WHERE dataset_id = ?",
  ).run(userId, datasetId);
}

/** An owner with a private dataset and S3 permission, plus a stranger with nothing. */
async function seedBase(visibility: "private" | "public" = "private"): Promise<{
  ownerId: number;
}> {
  const ownerId = await addUser("owner", "approved");
  addDataset(DATASET, ownerId, visibility);
  grantS3(ownerId, DATASET);
  return { ownerId };
}

function call(kind: "upload" | "download", datasetId: string, who: Who | null): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "X-CLI-Version": CLI_VERSION,
  };
  if (who) headers.Authorization = `Bearer ${KEYS[who]}`;
  return withStsRefusal(async (asked) => {
    stsRequests = asked;
    return app.request(
      `/datasets/${datasetId}/${kind}-credentials`,
      { method: "POST", headers, body: "{}" },
      {
        DB: realD1(db),
        ENVIRONMENT: "test",
        S3_BUCKET: "nemar",
        AWS_REGION: "us-east-2",
        AWS_ACCESS_KEY_ID: "AKIATEST",
        AWS_SECRET_ACCESS_KEY: "secret",
        S3_ENDPOINT_URL: s3.url,
      } as Bindings,
    );
  });
}

const KINDS = ["upload", "download"] as const;
const PAST_AUTH: Record<(typeof KINDS)[number], string> = {
  upload: "Failed to generate upload credentials",
  download: "Failed to generate download credentials",
};

async function expectLetThrough(kind: (typeof KINDS)[number], res: Response): Promise<void> {
  expect(res.status).toBe(502);
  expect((await res.json()).error).toBe(PAST_AUTH[kind]);
  expect(stsRequests).toHaveLength(1);
}

describe.each(KINDS)("POST /:id/%s-credentials, who is refused", (kind) => {
  test("no credential: 401", async () => {
    await seedBase();
    expect((await call(kind, DATASET, null)).status).toBe(401);
  });

  test("a revoked account is refused even when it owns the dataset and holds an S3 row", async () => {
    // The worst case for a stale-permission regression: every row the route
    // would otherwise accept is still there. Only the account status stops it.
    const ownerId = await addUser("revoked", "revoked");
    addDataset(DATASET, ownerId, "private");
    grantS3(ownerId, DATASET);
    const res = await call(kind, DATASET, "revoked");
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Account not approved");
    expect(body.status).toBe("revoked");
  });

  test("a pending account is refused, with the verify-your-email message", async () => {
    await seedBase();
    await addUser("pending", "pending");
    const res = await call(kind, DATASET, "pending");
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Account not approved");
    expect(body.status).toBe("pending");
  });

  test("a signed-in non-collaborator gets 403 on an EXISTING dataset", async () => {
    // The live suite's "unauthorized" case targets a dataset that does not
    // exist, which exercises the 404 path. This one exercises the check.
    await seedBase();
    await addUser("stranger", "approved");
    const res = await call(kind, DATASET, "stranger");
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/^Only dataset owner or collaborators can /);
  });

  test("a verified (base-tier) account with no relation to the dataset gets 403", async () => {
    await seedBase();
    await addUser("verified", "verified", 0);
    const res = await call(kind, DATASET, "verified");
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/^Only dataset owner or collaborators can /);
  });

  test("a collaborator of a DIFFERENT dataset gets no access to this one", async () => {
    const { ownerId } = await seedBase();
    addDataset(OTHER_DATASET, ownerId, "private");
    const collab = await addUser("collaborator", "approved");
    addCollaborator(collab, OTHER_DATASET);
    grantS3(collab, OTHER_DATASET);
    const res = await call(kind, DATASET, "collaborator");
    expect(res.status).toBe(403);
  });

  test("an unknown dataset is 404, not 403", async () => {
    await seedBase();
    expect((await call(kind, "nm000999", "owner")).status).toBe(404);
  });

  test.each(["nm00281", "nm100000", "NM000281", "nm000281x", "zz000281"])(
    "a malformed dataset id (%s) is 400 before any lookup",
    async (badId) => {
      await seedBase();
      const res = await call(kind, badId, "owner");
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Invalid dataset ID format");
    },
  );
});

describe.each(KINDS)("POST /:id/%s-credentials, who is let through", (kind) => {
  test("the owner", async () => {
    await seedBase();
    await expectLetThrough(kind, await call(kind, DATASET, "owner"));
  });

  test("a collaborator with an S3 permission row", async () => {
    await seedBase();
    const collab = await addUser("collaborator", "approved");
    addCollaborator(collab, DATASET);
    grantS3(collab, DATASET);
    await expectLetThrough(kind, await call(kind, DATASET, "collaborator"));
  });
});

describe("the two routes differ where they should", () => {
  test("a collaborator WITHOUT an S3 permission row: upload refused, download allowed", async () => {
    await seedBase();
    const collab = await addUser("collaborator", "approved");
    addCollaborator(collab, DATASET);

    const up = await call("upload", DATASET, "collaborator");
    expect(up.status).toBe(403);
    expect((await up.json()).error).toBe("You do not have S3 upload permission for this dataset");

    await expectLetThrough("download", await call("download", DATASET, "collaborator"));
  });

  test("download-credentials refuses a PUBLIC dataset, even for its owner", async () => {
    await seedBase("public");
    const res = await call("download", DATASET, "owner");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Public datasets do not require download credentials");
  });

  test("upload-credentials still serves the owner of a public dataset", async () => {
    await seedBase("public");
    await expectLetThrough("upload", await call("upload", DATASET, "owner"));
  });
});

describe("the inline STS policies bound what an issued credential can do", () => {
  interface Statement {
    Effect: string;
    Action: string | string[];
    Resource: string;
  }
  const statements = (policy: string): Statement[] => JSON.parse(policy).Statement;
  const actions = (s: Statement): string[] =>
    [...(Array.isArray(s.Action) ? s.Action : [s.Action])].sort();
  const BUCKET = "nemar-test-bucket";
  const BUCKET_ARN = `arn:aws:s3:::${BUCKET}`;
  const OBJECTS_ARN = `${BUCKET_ARN}/${DATASET}/objects/*`;

  /** Each policy as [resource, sorted actions] pairs: the whole grant, exactly. */
  const grants = (policy: string): [string, string[]][] =>
    statements(policy).map((s) => [s.Resource, actions(s)]);

  test("the upload policy grants exactly these actions on exactly these resources", () => {
    const policy = generateUploadPolicy(BUCKET, publicStorageRoot(DATASET));
    for (const s of statements(policy)) expect(s.Effect).toBe("Allow");
    // GetObject is deliberate (it also authorizes the HEAD git-annex checks for
    // content with); an added action, such as DeleteObject on either statement,
    // is a wider credential and has to change this line.
    expect(grants(policy)).toEqual([
      [OBJECTS_ARN, ["s3:GetObject", "s3:PutObject"]],
      [BUCKET_ARN, ["s3:CreateBucket", "s3:GetBucketLocation", "s3:ListBucket"]],
    ]);
  });

  test("the download policy grants exactly these actions on exactly these resources", () => {
    const policy = generateDownloadPolicy(BUCKET, publicStorageRoot(DATASET));
    for (const s of statements(policy)) expect(s.Effect).toBe("Allow");
    expect(grants(policy)).toEqual([
      [OBJECTS_ARN, ["s3:GetObject"]],
      [BUCKET_ARN, ["s3:ListBucket"]],
    ]);
  });

  test.each([
    ["upload", generateUploadPolicy, ["s3:PutObject", "s3:GetObject"]],
    ["download", generateDownloadPolicy, ["s3:GetObject"]],
  ] as const)(
    "the %s policy of a staged dataset lists its own objects and nothing else",
    (_kind, generate, objectActions) => {
      expect(JSON.parse(generate(BUCKET, storageRoot(DATASET, "prepublish")))).toEqual({
        Version: "2012-10-17",
        Statement: [
          {
            Sid: expect.any(String),
            Effect: "Allow",
            Action: objectActions,
            Resource: `${BUCKET_ARN}/prepublish/${DATASET}/objects/*`,
          },
          {
            Sid: expect.any(String),
            Effect: "Allow",
            Action: "s3:ListBucket",
            Resource: BUCKET_ARN,
            Condition: { StringLike: { "s3:prefix": `prepublish/${DATASET}/objects/*` } },
          },
        ],
      });
    },
  );

  test("no resource in either policy has a wildcard ahead of the dataset prefix", () => {
    for (const policy of [
      generateUploadPolicy(BUCKET, publicStorageRoot(DATASET)),
      generateDownloadPolicy(BUCKET, publicStorageRoot(DATASET)),
    ]) {
      for (const s of statements(policy)) {
        // Everything ahead of "/objects/" (or the whole ARN, for the bucket
        // statement) is literal: bucket and dataset id, no pattern.
        expect(s.Resource.split("/objects/")[0]).not.toContain("*");
      }
    }
  });
});
