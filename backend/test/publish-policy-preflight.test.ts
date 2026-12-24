/**
 * Publication S3 bucket-policy size preflight (#3187, ADR 0145).
 *
 * Removing a dataset from a wildcard-covered decade, hundred, or 10,000-id block
 * expands the wildcard into explicit entries and can push the candidate policy
 * past AWS's 20,480-byte cap. These tests verify end-to-end against realD1,
 * real admin routes, and the local S3 stand-in:
 *
 *  - An approval whose wildcard expansion exceeds 20,480 bytes is refused with
 *    a non-retryable 409 BEFORE entering `approving`, reporting projected bytes
 *    vs 20,480, alerting admins, and issuing zero S3 PUTs.
 *  - A publication near the 20,480-byte limit that fits only changes the
 *    intended dataset's access while preserving unrelated private objects,
 *    `staging/`, and restricted derivative carve-outs (for both the published
 *    dataset and unrelated `noderiv`/`unknown` datasets).
 *  - The preflight respects ADR 0145's closed-derivatives fallback when exact
 *    derivative entries do not fit beside the dataset carve-outs.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { PUBLICATION_STEPS } from "../../shared/publication-steps";
import { adminRoutes } from "../src/routes/admin";
import {
  type BucketPolicy,
  MAX_BUCKET_POLICY_BYTES,
  PUBLIC_ACCESS_SID,
  STAGING_PREFIX,
  areDerivativesClosed,
  closedDerivativesArn,
  derivativesArn,
  isDatasetPrivate,
  isDerivativesPrivate,
  listPrivateDatasets,
  policyByteSize,
  prefixArn,
  removePrivateDataset,
} from "../src/services/bucket-policy";
import { type PresignedUrlOptions, preflightDatasetPublicPolicy } from "../src/services/s3";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { mainRefAnswer, markDatasetScreensClean } from "./helpers/identifier-screen";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const BUCKET = "nemar";
const ADMIN_EMAIL = "preflight-admin@example.org";
const ADMIN_KEY = "preflight-admin-key-0123456789abcdef0123456789abcd";
const OWNER_KEY = "preflight-owner-key-0123456789abcdef0123456789abcd";
const TARGET_DATASET = "nm000543";
const OTHER_PRIVATE = "nm000999";
const OTHER_NODERIV_PUBLIC = "nm000101";

let github: ReturnType<typeof Bun.serve>;
let s3: S3ManifestStandin;
let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let ownerId: number;

function s3Opts(): PresignedUrlOptions {
  return {
    bucket: BUCKET,
    region: "us-east-2",
    accessKeyId: "ASIASTANDINONLY00000",
    secretAccessKey: "standin-secret-never-real",
    endpointUrl: s3.url,
  };
}

function makeEnv(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    GITHUB_ADMIN_PAT: "test-pat",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: s3.url,
    DEV_ADMIN_NOTIFICATIONS: "1",
    DEV_EMAIL_ALLOWLIST: ADMIN_EMAIL,
    EMAIL: CAPTURE_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
  } as Bindings;
}

function rawPolicy(entries: string[], extraArns: string[] = []): BucketPolicy {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: PUBLIC_ACCESS_SID,
        Effect: "Allow",
        Principal: "*",
        Action: "s3:GetObject",
        NotResource: [...entries.map((e) => prefixArn(BUCKET, e)), ...extraArns],
      },
    ],
  };
}

async function seedUser(
  username: string,
  email: string,
  role: string,
  key: string,
): Promise<number> {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, given_name, family_name)
     VALUES (?, ?, 'x', 'approved', ?, 1, 'Test', 'User')`,
  ).run(username, email, role);
  const id = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username)?.id as number;
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    id,
    await hashApiKey(key),
    key.slice(0, 8),
  );
  return id;
}

function seedDataset(
  datasetId: string,
  opts: { visibility?: "private" | "public"; licenseTier?: string } = {},
): void {
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, license_tier)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    datasetId,
    `Dataset ${datasetId}`,
    ownerId,
    `nemarDatasets/${datasetId}`,
    opts.visibility ?? "private",
    opts.licenseTier ?? "permissive",
  );
}

beforeAll(() => {
  github = Bun.serve({
    port: 0,
    fetch(req) {
      return mainRefAnswer(req) ?? new Response(null, { status: 204 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
});

afterAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop(true);
});

beforeEach(async () => {
  s3 = startS3ManifestStandin();
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  ownerId = await seedUser("preflightowner", "preflight-owner@example.org", "member", OWNER_KEY);
  await seedUser("preflightadmin", ADMIN_EMAIL, "admin", ADMIN_KEY);
});

afterEach(() => {
  s3.stop();
});

describe("publication S3 bucket-policy size preflight (#3187)", () => {
  test("refuses approval BEFORE entering approving when wildcard expansion exceeds 20,480 bytes", async () => {
    seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "noderiv" });
    seedDataset(OTHER_PRIVATE, { visibility: "private", licenseTier: "permissive" });
    seedDataset(OTHER_NODERIV_PUBLIC, { visibility: "public", licenseTier: "noderiv" });
    db.run(
      `INSERT INTO publication_requests
         (dataset_id, status, requested_by, requested_at, updated_at, steps_completed)
       VALUES ('${TARGET_DATASET}', 'requested', ${ownerId}, datetime('now', '-1 hour'),
               datetime('now', '-1 hour'), '[]')`,
    );
    markDatasetScreensClean(db, TARGET_DATASET);

    // Pad with sparse unrelated private datasets until expanding `nm0005??`
    // (making `nm000543` public) pushes the candidate policy past 20,480 bytes
    // even with the closed derivative entry.
    const pad: string[] = [];
    const derivativeIds = [TARGET_DATASET, OTHER_NODERIV_PUBLIC];
    const build = () =>
      rawPolicy(
        [STAGING_PREFIX, "nm0005??", OTHER_PRIVATE, ...pad],
        [derivativesArn(BUCKET, OTHER_NODERIV_PUBLIC)],
      );
    while (
      policyByteSize(removePrivateDataset(build(), BUCKET, TARGET_DATASET, derivativeIds)) <=
      MAX_BUCKET_POLICY_BYTES
    ) {
      pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
    }
    const initialPolicy = build();
    expect(policyByteSize(initialPolicy)).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
    const expectedProjectedBytes = policyByteSize(
      removePrivateDataset(initialPolicy, BUCKET, TARGET_DATASET, derivativeIds),
    );
    expect(expectedProjectedBytes).toBeGreaterThan(MAX_BUCKET_POLICY_BYTES);

    s3.setBucketPolicy(initialPolicy);
    const policyBefore = JSON.stringify(s3.getBucketPolicy());

    await withMailCapture(async (calls) => {
      const res = await app.request(
        `/admin/publish/${TARGET_DATASET}/approve`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ADMIN_KEY}`,
            "Content-Type": "application/json",
            "X-CLI-Version": "99.0.0",
          },
          body: JSON.stringify({}),
        },
        makeEnv(),
      );

      expect(res.status).toBe(409);
      const body = (await res.json()) as {
        error: string;
        code: string;
        projected_bytes: number;
        current_bytes: number;
        max_bytes: number;
      };
      expect(body.code).toBe("bucket_policy_full");
      expect(body.projected_bytes).toBe(expectedProjectedBytes);
      expect(body.max_bytes).toBe(MAX_BUCKET_POLICY_BYTES);
      expect(body.error).toContain(String(expectedProjectedBytes));
      expect(body.error).toContain(String(MAX_BUCKET_POLICY_BYTES));

      // Admin alert mailed once under publication_full (distinct from dataset creation `full`).
      expect(sendsTo(calls, ADMIN_EMAIL).map((m) => m.subject)).toEqual([
        "[NEMAR] ALERT: bucket policy full, publication refused",
      ]);
      const stamp = db
        .query<{ resource_id: string }, []>(
          "SELECT resource_id FROM audit_log WHERE action = 'storage_policy_alert'",
        )
        .all()
        .map((r) => r.resource_id);
      expect(stamp).toEqual(["publication_full"]);
    });

    // Request NEVER entered `approving` and `approved_by` was not mutated.
    const row = db
      .query<{ status: string; approved_by: number | null; steps_completed: string }, [string]>(
        "SELECT status, approved_by, steps_completed FROM publication_requests WHERE dataset_id = ?",
      )
      .get(TARGET_DATASET);
    expect(row).toEqual({ status: "requested", approved_by: null, steps_completed: "[]" });

    // Zero S3 PUTs; policy is byte-for-byte unchanged and no access control was relaxed.
    expect(s3.log.filter((r) => r.method === "PUT")).toHaveLength(0);
    expect(JSON.stringify(s3.getBucketPolicy())).toBe(policyBefore);
    const stored = s3.getBucketPolicy() as BucketPolicy;
    expect(isDatasetPrivate(stored, BUCKET, TARGET_DATASET)).toBe(true);
    expect(isDatasetPrivate(stored, BUCKET, OTHER_PRIVATE)).toBe(true);
    expect(isDerivativesPrivate(stored, BUCKET, OTHER_NODERIV_PUBLIC)).toBe(true);
  });

  test.each([
    { wildcard: "nm0005??", first: 500, count: 100 },
    { wildcard: "nm00????", first: 0, count: 10_000 },
  ])(
    "near-cap publication from $wildcard only changes the intended dataset's access",
    async ({ wildcard, first, count }) => {
      seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "noderiv" });
      seedDataset(OTHER_PRIVATE, { visibility: "private", licenseTier: "permissive" });
      const otherPublic = "on000101";
      seedDataset(otherPublic, { visibility: "public", licenseTier: "noderiv" });

      const allExceptS3 = PUBLICATION_STEPS.filter((step) => step !== "s3_public_read");
      db.query(
        `INSERT INTO publication_requests
         (dataset_id, status, requested_by, requested_at, updated_at, steps_completed)
       VALUES (?, 'approving', ?, datetime('now', '-2 hours'),
               datetime('now', '-1 hour'), ?)`,
      ).run(TARGET_DATASET, ownerId, JSON.stringify(allExceptS3));

      // Find the largest padding that fits without repricing the wildcard for
      // every added ARN. The spaced ids stay explicit, and once even the
      // closed derivative entry no longer fits, no larger padding can fit.
      const pad = Array.from({ length: 1_000 }, (_, i) => `on${String(i * 10).padStart(6, "0")}`);
      const derivativeIds = [TARGET_DATASET, otherPublic];
      const build = (padCount: number) =>
        rawPolicy(
          [STAGING_PREFIX, wildcard, OTHER_PRIVATE, ...pad.slice(0, padCount)],
          [derivativesArn(BUCKET, otherPublic)],
        );
      let fits = 0;
      let over = pad.length;
      while (fits + 1 < over) {
        const mid = Math.floor((fits + over) / 2);
        const candidate = removePrivateDataset(build(mid), BUCKET, TARGET_DATASET, derivativeIds);
        if (policyByteSize(candidate) <= MAX_BUCKET_POLICY_BYTES) fits = mid;
        else over = mid;
      }
      s3.setBucketPolicy(build(fits));

      // Read-only preflight: fits, zero PUTs.
      const preflight = await preflightDatasetPublicPolicy(s3Opts(), TARGET_DATASET, realD1(db));
      expect(preflight.ok).toBe(true);
      expect(preflight.noWriteNeeded).toBe(false);
      expect(preflight.bytes).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
      expect(preflight.bytes).toBeGreaterThan(MAX_BUCKET_POLICY_BYTES - 200);
      expect(s3.log.filter((r) => r.method === "PUT")).toHaveLength(0);

      const pending: Promise<unknown>[] = [];
      const response = await withMailCapture(() =>
        app.request(
          `/admin/publish/${TARGET_DATASET}/approve`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ADMIN_KEY}`,
              "Content-Type": "application/json",
              "X-CLI-Version": "99.0.0",
            },
            body: JSON.stringify({ resume: true }),
          },
          makeEnv(),
          {
            waitUntil: (promise: Promise<unknown>) => pending.push(promise),
            passThroughOnException: () => {},
          } as unknown as ExecutionContext,
        ),
      );
      await Promise.all(pending);
      expect(response.status).toBe(200);
      const after = s3.getBucketPolicy() as BucketPolicy;
      expect(policyByteSize(after)).toBe(preflight.bytes);

      // Intended release is public.
      expect(isDatasetPrivate(after, BUCKET, TARGET_DATASET)).toBe(false);

      // Restricted derivatives for BOTH the newly published noderiv dataset and
      // unrelated noderiv datasets remain private.
      expect(isDerivativesPrivate(after, BUCKET, TARGET_DATASET)).toBe(true);
      expect(isDerivativesPrivate(after, BUCKET, otherPublic)).toBe(true);

      const privateIds = new Set(listPrivateDatasets(after, BUCKET));
      for (let i = first; i < first + count; i++) {
        const sibling = `nm${String(i).padStart(6, "0")}`;
        if (sibling === TARGET_DATASET) continue;
        expect(privateIds.has(sibling)).toBe(true);
      }
      expect(privateIds.has(OTHER_PRIVATE)).toBe(true);
      for (const id of pad.slice(0, fits)) {
        expect(privateIds.has(id)).toBe(true);
      }

      // `staging/` remains excluded first.
      const notResource = after.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID)
        ?.NotResource as string[];
      expect(notResource[0]).toBe(prefixArn(BUCKET, STAGING_PREFIX));
    },
  );

  test("preflight respects ADR 0145 closed-derivatives fallback when exact derivative entries overflow", async () => {
    seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "noderiv" });
    // Seed 20 public noderiv datasets so exact derivative entries cost ~1 KB,
    // while closedDerivativesArn costs 1 entry (~45 B).
    const publicNoderiv: string[] = [];
    for (let i = 100; i < 120; i++) {
      const id = `nm000${i}`;
      publicNoderiv.push(id);
      seedDataset(id, { visibility: "public", licenseTier: "noderiv" });
    }

    // Pad until exact derivative entries push the candidate over 20,480 bytes,
    // while closedDerivativesArn still fits.
    const pad: string[] = [];
    const build = () =>
      rawPolicy(
        [STAGING_PREFIX, "nm00054?", ...pad],
        publicNoderiv.map((id) => derivativesArn(BUCKET, id)),
      );
    while (
      !areDerivativesClosed(
        removePrivateDataset(build(), BUCKET, TARGET_DATASET, [TARGET_DATASET, ...publicNoderiv]),
        BUCKET,
      )
    ) {
      pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
    }

    s3.setBucketPolicy(build());
    const preflight = await preflightDatasetPublicPolicy(s3Opts(), TARGET_DATASET, realD1(db));
    expect(preflight.ok).toBe(true);
    expect(preflight.derivativesClosed).toBe(true);
    expect(preflight.bytes).toBeLessThanOrEqual(MAX_BUCKET_POLICY_BYTES);
    expect(s3.log.filter((r) => r.method === "PUT")).toHaveLength(0);

    // Sanity check: the candidate policy actually uses closedDerivativesArn.
    const candidate = removePrivateDataset(build(), BUCKET, TARGET_DATASET, [
      TARGET_DATASET,
      ...publicNoderiv,
    ]);
    const nr = candidate.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID)
      ?.NotResource as string[];
    expect(nr).toContain(closedDerivativesArn(BUCKET));
  });

  test("resume with s3_public_read pending refuses with 409 preserving last_error/updated_at, then succeeds once capacity is freed", async () => {
    seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "permissive" });
    seedDataset(OTHER_PRIVATE, { visibility: "private", licenseTier: "permissive" });
    const priorUpdatedAt = "2026-12-15 00:00:00";
    const priorError = "prior policy full error";
    db.run(
      `INSERT INTO publication_requests
         (dataset_id, status, requested_by, requested_at, updated_at, last_error, steps_completed)
       VALUES ('${TARGET_DATASET}', 'approving', ${ownerId}, datetime('now', '-2 hours'),
               '${priorUpdatedAt}', '${priorError}', '["ci_check","enrichment_check"]')`,
    );
    markDatasetScreensClean(db, TARGET_DATASET);

    const pad: string[] = [];
    const build = () => rawPolicy([STAGING_PREFIX, "nm0005??", OTHER_PRIVATE, ...pad]);
    while (
      policyByteSize(removePrivateDataset(build(), BUCKET, TARGET_DATASET, [])) <=
      MAX_BUCKET_POLICY_BYTES
    ) {
      pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
    }
    s3.setBucketPolicy(build());

    // First resume while full: refused BEFORE mutating last_error or updated_at.
    await withMailCapture(async () => {
      const res = await app.request(
        `/admin/publish/${TARGET_DATASET}/approve`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ADMIN_KEY}`,
            "Content-Type": "application/json",
            "X-CLI-Version": "99.0.0",
          },
          body: JSON.stringify({ resume: true }),
        },
        makeEnv(),
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code: string; projected_bytes: number };
      expect(body.code).toBe("bucket_policy_full");
      expect(body.projected_bytes).toBeGreaterThan(MAX_BUCKET_POLICY_BYTES);
    });

    const rowAfterRefusal = db
      .query<{ status: string; last_error: string | null; updated_at: string }, [string]>(
        "SELECT status, last_error, updated_at FROM publication_requests WHERE dataset_id = ?",
      )
      .get(TARGET_DATASET);
    expect(rowAfterRefusal).toEqual({
      status: "approving",
      last_error: priorError,
      updated_at: priorUpdatedAt,
    });
    expect(s3.log.filter((r) => r.method === "PUT")).toHaveLength(0);

    // Free capacity, then resume: preflight passes and s3_public_read flips TARGET_DATASET public.
    s3.setBucketPolicy(rawPolicy([STAGING_PREFIX, "nm0005??", OTHER_PRIVATE]));
    // Mark all steps after s3_public_read already done so the run completes cleanly after s3_public_read.
    const allExceptS3 = PUBLICATION_STEPS.filter((s) => s !== "s3_public_read");
    db.query("UPDATE publication_requests SET steps_completed = ? WHERE dataset_id = ?").run(
      JSON.stringify(allExceptS3),
      TARGET_DATASET,
    );

    const resAfterFree = await app.request(
      `/admin/publish/${TARGET_DATASET}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_KEY}`,
          "Content-Type": "application/json",
          "X-CLI-Version": "99.0.0",
        },
        body: JSON.stringify({ resume: true }),
      },
      makeEnv(),
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    expect(resAfterFree.status).toBe(200);
    expect(isDatasetPrivate(s3.getBucketPolicy() as BucketPolicy, BUCKET, TARGET_DATASET)).toBe(
      false,
    );
    expect(isDatasetPrivate(s3.getBucketPolicy() as BucketPolicy, BUCKET, OTHER_PRIVATE)).toBe(
      true,
    );
  });

  test("resume with s3_public_read already completed skips preflight completely (0 S3 policy GETs)", async () => {
    seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "permissive" });
    const doneSteps = PUBLICATION_STEPS.filter((s) => s !== "notify_user");
    db.run(
      `INSERT INTO publication_requests
         (dataset_id, status, requested_by, requested_at, updated_at, steps_completed)
       VALUES ('${TARGET_DATASET}', 'approving', ${ownerId}, datetime('now', '-2 hours'),
               datetime('now', '-1 hour'), '${JSON.stringify(doneSteps)}')`,
    );

    // Even with a full policy in S3, preflight is skipped when s3_public_read is already done.
    const pad: string[] = [];
    const build = () => rawPolicy([STAGING_PREFIX, "nm0005??", ...pad]);
    while (
      policyByteSize(removePrivateDataset(build(), BUCKET, TARGET_DATASET, [])) <=
      MAX_BUCKET_POLICY_BYTES
    ) {
      pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
    }
    s3.setBucketPolicy(build());

    const res = await app.request(
      `/admin/publish/${TARGET_DATASET}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_KEY}`,
          "Content-Type": "application/json",
          "X-CLI-Version": "99.0.0",
        },
        body: JSON.stringify({ resume: true }),
      },
      makeEnv(),
    );
    expect(res.status).toBe(200);
    // Zero S3 policy GETs or PUTs were issued.
    expect(s3.log.filter((r) => r.method === "GET" && r.path.includes("policy"))).toHaveLength(0);
    expect(s3.log.filter((r) => r.method === "PUT")).toHaveLength(0);
  });

  test("stepS3PublicRead returns non-retryable 409 without retrying if policy fills between preflight and stepS3PublicRead", async () => {
    seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "permissive" });
    const allExceptS3 = PUBLICATION_STEPS.filter((s) => s !== "s3_public_read");
    db.run(
      `INSERT INTO publication_requests
         (dataset_id, status, requested_by, requested_at, updated_at, steps_completed)
       VALUES ('${TARGET_DATASET}', 'approving', ${ownerId}, datetime('now', '-2 hours'),
               datetime('now', '-1 hour'), '${JSON.stringify(allExceptS3)}')`,
    );

    const fittingPolicy = rawPolicy([STAGING_PREFIX, "nm0005??"]);
    const pad: string[] = [];
    const buildFull = () => rawPolicy([STAGING_PREFIX, "nm0005??", ...pad]);
    while (
      policyByteSize(removePrivateDataset(buildFull(), BUCKET, TARGET_DATASET, [])) <=
      MAX_BUCKET_POLICY_BYTES
    ) {
      pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
    }
    const fullPolicy = buildFull();
    const expectedProjectedBytes = policyByteSize(
      removePrivateDataset(fullPolicy, BUCKET, TARGET_DATASET, []),
    );

    let policyGetCount = 0;
    let putCount = 0;
    const racingS3 = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.searchParams.has("policy")) {
          policyGetCount++;
          // 1st GET (preflight) fits; 2nd GET (stepS3PublicRead) is full.
          return Response.json(policyGetCount === 1 ? fittingPolicy : fullPolicy);
        }
        if (req.method === "PUT") {
          putCount++;
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    });

    try {
      await withMailCapture(async (calls) => {
        const res = await app.request(
          `/admin/publish/${TARGET_DATASET}/approve`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ADMIN_KEY}`,
              "Content-Type": "application/json",
              "X-CLI-Version": "99.0.0",
            },
            body: JSON.stringify({ resume: true }),
          },
          { ...makeEnv(), S3_ENDPOINT_URL: `http://127.0.0.1:${racingS3.port}` },
        );

        expect(res.status).toBe(409);
        const body = (await res.json()) as {
          code: string;
          step: string;
          projected_bytes: number;
          max_bytes: number;
          step_results: Array<{ step: string; attempts: number }>;
        };
        expect(body.code).toBe("bucket_policy_full");
        expect(body.step).toBe("s3_public_read");
        expect(body.projected_bytes).toBe(expectedProjectedBytes);
        expect(body.max_bytes).toBe(MAX_BUCKET_POLICY_BYTES);
        // withRetry must NOT retry BucketPolicyFullError (exactly 1 preflight GET + 1 step GET).
        expect(policyGetCount).toBe(2);
        expect(putCount).toBe(0);
        const alerts = sendsTo(calls, ADMIN_EMAIL);
        expect(alerts.map((m) => m.subject)).toEqual([
          "[NEMAR] ALERT: bucket policy full, publication refused",
        ]);
        expect(alerts[0]?.text).toContain(
          "Nothing was written to the bucket policy and the dataset is still private; free policy space, then resume the approval with --resume.",
        );
      });

      const row = db
        .query<{ status: string; last_error: string | null; steps_completed: string }, [string]>(
          "SELECT status, last_error, steps_completed FROM publication_requests WHERE dataset_id = ?",
        )
        .get(TARGET_DATASET);
      expect(row?.status).toBe("approving");
      expect(row?.last_error).toContain(String(expectedProjectedBytes));
      expect(JSON.parse(row?.steps_completed ?? "null")).not.toContain("s3_public_read");
    } finally {
      racingS3.stop(true);
    }
  });

  test("preflight read failure (HTTP 500) falls through cleanly to stepS3PublicRead which fails closed", async () => {
    seedDataset(TARGET_DATASET, { visibility: "private", licenseTier: "permissive" });
    const allExceptS3 = PUBLICATION_STEPS.filter((s) => s !== "s3_public_read");
    db.run(
      `INSERT INTO publication_requests
         (dataset_id, status, requested_by, requested_at, updated_at, steps_completed)
       VALUES ('${TARGET_DATASET}', 'approving', ${ownerId}, datetime('now', '-2 hours'),
               datetime('now', '-1 hour'), '${JSON.stringify(allExceptS3)}')`,
    );

    const pad: string[] = [];
    const buildFull = () => rawPolicy([STAGING_PREFIX, "nm0005??", ...pad]);
    while (
      policyByteSize(removePrivateDataset(buildFull(), BUCKET, TARGET_DATASET, [])) <=
      MAX_BUCKET_POLICY_BYTES
    ) {
      pad.push(`on${String(pad.length * 10).padStart(6, "0")}`);
    }
    const fullPolicy = buildFull();

    let policyGetCount = 0;
    let putCount = 0;
    const flakyS3 = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.searchParams.has("policy")) {
          policyGetCount++;
          // 1st GET (preflight) fails with HTTP 500; 2nd GET (stepS3PublicRead) returns full policy.
          if (policyGetCount === 1) {
            return new Response("Internal S3 Error", { status: 500 });
          }
          return Response.json(fullPolicy);
        }
        if (req.method === "PUT") {
          putCount++;
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    });

    try {
      await withMailCapture(async () => {
        const res = await app.request(
          `/admin/publish/${TARGET_DATASET}/approve`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ADMIN_KEY}`,
              "Content-Type": "application/json",
              "X-CLI-Version": "99.0.0",
            },
            body: JSON.stringify({ resume: true }),
          },
          { ...makeEnv(), S3_ENDPOINT_URL: `http://127.0.0.1:${flakyS3.port}` },
        );

        // Preflight fell through on 500, and stepS3PublicRead failed closed with 409.
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string; step: string };
        expect(body.code).toBe("bucket_policy_full");
        expect(body.step).toBe("s3_public_read");
        expect(policyGetCount).toBe(2);
        expect(putCount).toBe(0);
      });
    } finally {
      flakyS3.stop(true);
    }
  });
});
