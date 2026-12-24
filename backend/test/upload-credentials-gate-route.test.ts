/**
 * The service-access upload gate at the HTTP boundary (#1018).
 *
 * The gate DECISION is unit-tested (upload-gate.unit.test.ts) and the 403 text
 * is pinned on /:id/upload-urls (upload-gate-message-route.test.ts), but a pure
 * function cannot catch the route calling it from the wrong place: moved
 * outside the `!hasRole(admin)` block, reordered ahead of the S3-permission
 * check, or dropped from one entry point. This file closes the remaining gaps
 * on the real routes:
 *
 *   - POST /:id/upload-credentials, which had no route-level test at all;
 *   - the sandbox exemption and the admin bypass on BOTH byte-flow routes;
 *   - POST /datasets for a plain member, in production, without service access.
 *
 * Real engine: bun:sqlite behind realD1 with every migration applied, real Hono
 * dispatch through authMiddleware and cliVersionGuard, real hashed tokens.
 *
 * "The gate let the request through" is asserted as the SPECIFIC next outcome,
 * never `not 403` (which a 401 or a 400 also satisfies). On /upload-credentials
 * that is the route's own 502 "Failed to generate upload credentials", after the
 * one request to AWS STS, which has no endpoint override and is refused here by a
 * canned answer; on /upload-urls it is a signed URL. Either is only reachable
 * after every gate has said yes. The last gate before them reads the bucket
 * policy for the private dataset's own entry (prepublish-deposits.test.ts), so
 * the local S3 stand-in holds a policy with one. Expected console output is
 * captured, not printed.
 *
 * What these route tests cannot show: that the route passes the REQUESTED
 * dataset to generateUploadPolicy and on to STS, because that call needs AWS and
 * nothing here reaches it. The live test/iam-removal.test.ts covers it.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { datasetRoutes } from "../src/routes/datasets";
import { buildPublicAccessPolicy } from "../src/services/bucket-policy";
import { hashApiKey } from "../src/services/token";
import { SERVICE_ACCESS_ERROR } from "../src/services/upload-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";
import { withStsRefusal } from "./helpers/sts-refusal";

const KEY = "credgate-user-key-0123456789abcdef0123456789ab";
const CLI_VERSION = "0.9.16";
const REAL_ID = "nm000281";
const SANDBOX_ID = "xx000281";

const PAST_GATE_CREDENTIALS = { status: 502, error: "Failed to generate upload credentials" };

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let s3: S3ManifestStandin;
let stsRequests: URL[];
let originalError: typeof console.error;
let logged: string[];

beforeEach(() => {
  db = freshDb();
  s3 = startS3ManifestStandin();
  s3.setBucketPolicy(buildPublicAccessPolicy("nemar", [REAL_ID, SANDBOX_ID]));
  stsRequests = [];
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", datasetRoutes);
  originalError = console.error;
  logged = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
});

afterEach(() => {
  s3.stop();
  console.error = originalError;
});

interface Seed {
  role: "member" | "admin";
  serviceAccess: 0 | 1;
  sandbox: boolean;
  /** Give the user the user_s3_permissions row the routes check before the gate. */
  s3Permission?: boolean;
}

/** One user who owns one dataset; returns the dataset id. */
async function seed(opts: Seed): Promise<string> {
  const datasetId = opts.sandbox ? SANDBOX_ID : REAL_ID;
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        service_access, sandbox_completed)
     VALUES ('gateowner', 'gateowner@example.org', 'x', 'approved', ?, 1, ?, 1)`,
  ).run(opts.role, opts.serviceAccess);
  const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='gateowner'").get();
  if (!u) throw new Error("seed: user insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(KEY),
    KEY.slice(0, 8),
  );
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Gate Fixture', ?, ?, ?, 'private', 'active')`,
  ).run(datasetId, u.id, `nemarDatasets/${datasetId}`, opts.sandbox ? 1 : 0);
  if (opts.s3Permission ?? true) {
    db.query("INSERT INTO user_s3_permissions (user_id, s3_prefix) VALUES (?, ?)").run(
      u.id,
      datasetId,
    );
  }
  return datasetId;
}

function post(path: string, body: unknown): Promise<Response> {
  return withStsRefusal(async (asked) => {
    stsRequests = asked;
    return app.request(
      path,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
          "X-CLI-Version": CLI_VERSION,
        },
        body: JSON.stringify(body),
      },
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

const credentials = (id: string) => post(`/datasets/${id}/upload-credentials`, {});
const signing = (id: string, files: string[]) => post(`/datasets/${id}/upload-urls`, { files });

/** Past every gate: STS was asked, once, for a session on this dataset, and only its refusal ended it. */
async function expectPastGate(res: Response, id: string): Promise<void> {
  expect(res.status).toBe(PAST_GATE_CREDENTIALS.status);
  expect((await res.json()).error).toBe(PAST_GATE_CREDENTIALS.error);
  expect(stsRequests.map((url) => url.searchParams.get("Name"))).toEqual([`upload-${id}`]);
}

/** Past every gate: the URL is signed, under the dataset's own objects/. */
async function expectSigned(id: string): Promise<void> {
  const res = await signing(id, ["dataset_description.json"]);
  expect(res.status).toBe(200);
  const { upload_urls } = (await res.json()) as { upload_urls: Record<string, string> };
  const url = new URL(upload_urls["dataset_description.json"] as string);
  expect(url.pathname).toBe(`/${id}/objects/dataset_description.json`);
  expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
  expect(logged).toEqual([]);
}

describe("POST /datasets/:id/upload-credentials, service-access gate", () => {
  test("a member without service access is refused on a real dataset", async () => {
    const id = await seed({ role: "member", serviceAccess: 0, sandbox: false });
    const res = await credentials(id);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ...SERVICE_ACCESS_ERROR });
  });

  test("a member with service access is let through to credential minting", async () => {
    const id = await seed({ role: "member", serviceAccess: 1, sandbox: false });
    const res = await credentials(id);
    await expectPastGate(res, id);
  });

  test("a sandbox dataset is exempt: no service access needed", async () => {
    const id = await seed({ role: "member", serviceAccess: 0, sandbox: true });
    const res = await credentials(id);
    await expectPastGate(res, id);
  });

  test("an admin skips the gate, even without service access", async () => {
    // The gate sits INSIDE the `!hasRole(admin)` block. An admin owns the
    // dataset and has no user_s3_permissions row, so this also pins that the
    // S3-permission check is behind the same block.
    const id = await seed({ role: "admin", serviceAccess: 0, sandbox: false, s3Permission: false });
    const res = await credentials(id);
    await expectPastGate(res, id);
  });

  test("the S3-permission check answers before the service-access gate", async () => {
    // Order is observable: a member with neither gets the permission message,
    // not the service-access one. Reordering would change what they are told.
    const id = await seed({
      role: "member",
      serviceAccess: 0,
      sandbox: false,
      s3Permission: false,
    });
    const res = await credentials(id);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("You do not have S3 upload permission for this dataset");
  });
});

describe("POST /datasets/:id/upload-urls, sandbox exemption and admin bypass", () => {
  test("a sandbox dataset is exempt: no service access needed", async () => {
    const id = await seed({ role: "member", serviceAccess: 0, sandbox: true });
    await expectSigned(id);
  });

  test("an admin skips the gate, even without service access", async () => {
    const id = await seed({ role: "admin", serviceAccess: 0, sandbox: false, s3Permission: false });
    await expectSigned(id);
  });
});

describe("POST /datasets/:id/upload-urls, file names", () => {
  test("every signed address is under the dataset's own objects/", async () => {
    const id = await seed({ role: "member", serviceAccess: 1, sandbox: false });
    const files = ["sub-01/eeg/a b.edf", "dataset_description.json"];
    const res = await signing(id, files);
    expect(res.status).toBe(200);
    const { upload_urls } = (await res.json()) as { upload_urls: Record<string, string> };
    expect(Object.keys(upload_urls)).toEqual(files);
    for (const url of Object.values(upload_urls)) {
      expect(new URL(url).pathname.startsWith(`/${id}/objects/`)).toBe(true);
    }
  });

  for (const char of ["\t", "\n", "\r"]) {
    test(`a name with ${JSON.stringify(char)} is refused, and nothing is signed`, async () => {
      const id = await seed({ role: "member", serviceAccess: 1, sandbox: false });
      const res = await signing(id, ["dataset_description.json", `sub-01/a${char}b.json`]);
      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(String(body.error)).toStartWith("Invalid file path");
      expect(body.upload_urls).toBeUndefined();
    });
  }

  for (const char of ["\t", "\n", "\r"]) {
    test(`dots around ${JSON.stringify(char)} do not reach another dataset`, async () => {
      // `new URL` drops these characters, and what is left would climb out of the prefix.
      const id = await seed({ role: "member", serviceAccess: 1, sandbox: false });
      const name = `.${char}./.${char}./${SANDBOX_ID}/objects/x.json`;
      expect(new URL(`https://s3.test/${id}/objects/${name}`).pathname).toBe(
        `/${SANDBOX_ID}/objects/x.json`,
      );
      const res = await signing(id, [name]);
      expect(res.status).toBe(400);
      expect(((await res.json()) as Record<string, unknown>).upload_urls).toBeUndefined();
    });
  }
});

describe("POST /datasets, a plain member without service access", () => {
  test("is refused when creating a real dataset in production", async () => {
    db.query(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                          service_access, sandbox_completed)
       VALUES ('gatecreator', 'gatecreator@example.org', 'x', 'approved', 'member', 1, 0, 1)`,
    ).run();
    const u = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username='gatecreator'")
      .get();
    if (!u) throw new Error("seed: user insert failed");
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      u.id,
      await hashApiKey(KEY),
      KEY.slice(0, 8),
    );
    const res = await app.request(
      "/datasets",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
          "X-CLI-Version": CLI_VERSION,
        },
        body: JSON.stringify({ name: "A real dataset", sandbox: false }),
      },
      { DB: realD1(db), ENVIRONMENT: "production" } as Bindings,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ...SERVICE_ACCESS_ERROR });
    // Refused before anything was created.
    expect(db.query("SELECT COUNT(*) AS n FROM datasets").get()).toEqual({ n: 0 });
  });
});
