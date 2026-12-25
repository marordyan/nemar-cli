/**
 * CI TIER: unit-pure. Hono dispatch, SQLite permissions, and offline URL signing. A private dataset gets
 * upload access only while the bucket policy has its entry, so the local S3 stand-in holds one; AWS STS,
 * which has no endpoint override, is a canned refusal.
 */
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { accountCopy } from "../../shared/contract/account-copy";
import { datasetRoutes } from "../src/routes/datasets";
import { buildPublicAccessPolicy } from "../src/services/bucket-policy";
import { hashApiKey } from "../src/services/token";
import { SERVICE_ACCESS_ERROR } from "../src/services/upload-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import { startS3ManifestStandin } from "./helpers/s3-manifest-standin";
import { withStsRefusal } from "./helpers/sts-refusal";

const KEY = "upload-permission-fixture-0123456789abcdef";
const BUCKET = "nemar-test-signing-fixture";
const PATH = "dataset_description.json";
const endpoints = [
  { route: "upload-urls", body: { files: [PATH] } },
  { route: "upload-credentials", body: {} },
] as const;

async function requestUpload(
  endpoint: (typeof endpoints)[number],
  permission: "read" | "read_write",
  serviceAccess: 0 | 1,
  isOwner = false,
): Promise<Response> {
  using db = freshDb();
  const dataset = nextTestDatasetId();
  const users = db
    .query<{ id: number }, [number]>(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
     VALUES ('byte-owner', 'byte-owner@nemar.test', 'x', 'approved', 'member', 1, 1),
            ('byte-collaborator', 'byte-collaborator@nemar.test', 'x', 'approved', 'member', 1, ?)
     RETURNING id`,
    )
    .all(serviceAccess);
  const [owner, collaborator] = users;
  if (!owner || !collaborator) throw new Error("Missing fixture accounts");
  const actor = isOwner ? owner : collaborator;
  const { lastInsertRowid: datasetPk } = db
    .query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, is_sandbox, visibility, status)
     VALUES (?, 'Upload permission fixture', ?, 0, 'private', 'active')`,
    )
    .run(dataset, owner.id);
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    actor.id,
    await hashApiKey(KEY),
    KEY.slice(0, 8),
  );
  db.query(
    "INSERT INTO dataset_collaborators (dataset_id, user_id, access_type, granted_by) VALUES (?, ?, 'invited', ?)",
  ).run(datasetPk, collaborator.id, owner.id);
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, ?, ?)",
  ).run(actor.id, dataset, permission, owner.id);

  using s3 = Object.assign(startS3ManifestStandin(), {
    [Symbol.dispose]() {
      this.stop();
    },
  });
  s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, [dataset]));

  // Presigning is local. STS refuses, so a permitted credentials call reaches its specific minting
  // error without sending an AWS request.
  const env = {
    DB: realD1(db),
    ENVIRONMENT: "test",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-1",
    S3_ENDPOINT_URL: s3.url,
    AWS_ACCESS_KEY_ID: "fixture-signing-key",
    AWS_SECRET_ACCESS_KEY: "fixture-signing-value",
  } as Bindings;
  const send = async () =>
    new Hono<{ Bindings: Bindings; Variables: Variables }>()
      .route("/datasets", datasetRoutes)
      .request(
        `/datasets/${dataset}/${endpoint.route}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
            "X-CLI-Version": "0.10.70",
          },
          body: JSON.stringify(endpoint.body),
        },
        env,
      );
  return await withStsRefusal(send);
}

async function expectUploadAuthorized(res: Response, route: (typeof endpoints)[number]["route"]) {
  const body = await res.json();
  if (route === "upload-urls") {
    expect(res.status).toBe(200);
    expect(body.upload_urls[PATH]).toContain("X-Amz-Signature=");
  } else {
    expect(res.status).toBe(502);
    expect(body).toEqual({ error: "Failed to generate upload credentials" });
  }
}

for (const endpoint of endpoints) {
  test(`${endpoint.route} refuses a read collaborator even with service access`, async () => {
    const res = await requestUpload(endpoint, "read", 1);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "collaborator_read_only",
      error: accountCopy("collaborator.access.read_only"),
    });
  });

  test(`${endpoint.route} authorizes a write collaborator with service access`, async () => {
    await expectUploadAuthorized(await requestUpload(endpoint, "read_write", 1), endpoint.route);
  });

  test(`${endpoint.route} still requires the write collaborator's service access`, async () => {
    const res = await requestUpload(endpoint, "read_write", 0);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(SERVICE_ACCESS_ERROR);
  });

  test(`${endpoint.route} authorizes the creator with their write permission`, async () => {
    await expectUploadAuthorized(
      await requestUpload(endpoint, "read_write", 1, true),
      endpoint.route,
    );
  });
}
