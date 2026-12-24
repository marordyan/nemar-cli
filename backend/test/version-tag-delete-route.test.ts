import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Bindings } from "../src/types/bindings";
import { makeAdminWebhookApp } from "./helpers/admin-webhook-app";
import { freshDb, realD1 } from "./helpers/d1";
import {
  REVIEW_APP_BINDINGS,
  dropStandInAppToken,
  seedStandInAppToken,
} from "./helpers/github-rulesets";
import { seedUser } from "./helpers/publication-review";

const ID = "nm001234";
const ADMIN_KEY = "version-tag-test-admin-key-0123456789abcdef";
const TAG = "v1.0.0";
const COMMIT = "a".repeat(40);
const KEY = "nm001234/archives/nm001234_v1.0.0.zip";
const REPO = `/repos/nemarDatasets/${ID}`;
const GITHUB_TOKEN = "test-github-installation";
const APPLY = { tag: TAG, dry_run: false, reason: "Tagged before publication" };
const PLAN_TAG = { tag: TAG, commit: COMMIT, release_id: 77 };
const ARCHIVE = { key: KEY, present: true };
const GITHUB_OVERRIDE = globalThis as { NEMAR_GITHUB_API_URL?: string };
const app = makeAdminWebhookApp();

let db: Database;
let actor: number;
let github: ReturnType<typeof Bun.serve>;
let s3: ReturnType<typeof Bun.serve>;
let previousGithubUrl: string | undefined;
let previousFetch: typeof fetch;
let outbound: string[];
let tags: Map<string, string>;
let releases: Map<string, number>;
let archives: Set<string>;
let calls: string[];
let forcedStatus: Map<string, number>;
let afterReleaseDelete: (() => void) | undefined;
let afterTagDelete: (() => void) | undefined;

function status(code: number) {
  return new Response(null, { status: code });
}

function githubResponse(req: Request) {
  const url = new URL(req.url);
  const path = url.pathname.slice(REPO.length);
  const call = `${req.method} ${path}`;
  calls.push(call);
  if (
    !url.pathname.startsWith(`${REPO}/`) ||
    req.headers.get("authorization") !== `Bearer ${GITHUB_TOKEN}`
  ) {
    return status(403);
  }
  const forced = forcedStatus.get(call);
  if (forced) return new Response("forced GitHub error", { status: forced });
  if (call === "GET /git/matching-refs/tags/v" && url.search === "?per_page=100") {
    return Response.json(
      [...tags.keys()].map((tag) => ({ ref: `refs/tags/${tag}`, object: { type: "tag" } })),
    );
  }
  if (call.startsWith("GET /commits/refs/tags/")) {
    const sha = tags.get(path.slice("/commits/refs/tags/".length));
    return sha ? Response.json({ sha }) : status(404);
  }
  if (call.startsWith("GET /releases/tags/")) {
    const id = releases.get(path.slice("/releases/tags/".length));
    return id ? Response.json({ id }) : status(404);
  }
  if (call.startsWith("DELETE /releases/")) {
    const id = Number(path.slice("/releases/".length));
    const tag = [...releases].find(([, releaseId]) => releaseId === id)?.[0];
    if (!tag) return status(404);
    releases.delete(tag);
    afterReleaseDelete?.();
    return status(204);
  }
  if (call.startsWith("DELETE /git/refs/tags/")) {
    if (!tags.delete(path.slice("/git/refs/tags/".length))) return status(404);
    afterTagDelete?.();
    return status(204);
  }
  return status(405);
}

async function s3Response(req: Request) {
  const url = new URL(req.url);
  if (req.method === "HEAD") {
    const call = `HEAD ${url.pathname}`;
    calls.push(call);
    return status(forcedStatus.get(call) ?? (archives.has(url.pathname.slice(1)) ? 200 : 404));
  }
  if (req.method === "POST" && url.pathname === "/" && url.search === "?delete") {
    calls.push("DELETE archive");
    if (req.headers.has("x-amz-bypass-governance-retention")) return status(400);
    const keys = [...(await req.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
    if (keys.length !== 1 || keys[0] !== KEY) return status(400);
    archives.delete(KEY);
    return new Response(`<DeleteResult><Deleted><Key>${KEY}</Key></Deleted></DeleteResult>`, {
      headers: { "Content-Type": "application/xml" },
    });
  }
  return status(405);
}

beforeEach(async () => {
  db = freshDb();
  actor = await seedUser(db, "version-tag-admin", "admin", ADMIN_KEY);
  db.run(
    "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility) VALUES (?, 'Version tag fixture', ?, 'private')",
    [ID, actor],
  );
  tags = new Map([[TAG, COMMIT]]);
  releases = new Map([[TAG, 77]]);
  archives = new Set([KEY]);
  calls = [];
  forcedStatus = new Map();
  afterReleaseDelete = undefined;
  afterTagDelete = undefined;
  github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: githubResponse });
  s3 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: s3Response });
  previousGithubUrl = GITHUB_OVERRIDE.NEMAR_GITHUB_API_URL;
  GITHUB_OVERRIDE.NEMAR_GITHUB_API_URL = github.url.origin;
  seedStandInAppToken(GITHUB_TOKEN);
  outbound = [];
  previousFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === github.url.origin || url.origin === s3.url.origin) {
      return previousFetch(input, init);
    }
    outbound.push(url.origin);
    return Promise.reject(new Error("Only the two local stand-ins are allowed"));
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = previousFetch;
  GITHUB_OVERRIDE.NEMAR_GITHUB_API_URL = previousGithubUrl;
  dropStandInAppToken();
  await Promise.all([github.stop(true), s3.stop(true)]);
  db.close();
  expect(outbound).toEqual([]);
});

async function call(body: unknown, id = ID, apiKey = ADMIN_KEY) {
  const response = await app.request(
    `/admin/datasets/${id}/version-tag/delete`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-CLI-Version": "99.0.0",
      },
      body: JSON.stringify(body),
    },
    {
      DB: realD1(db),
      ENVIRONMENT: "development",
      GITHUB_ADMIN_PAT: "unused-test-pat",
      ...REVIEW_APP_BINDINGS,
      S3_ENDPOINT_URL: s3.url.origin,
      S3_BUCKET: "version-tag-test",
      AWS_REGION: "us-east-2",
      AWS_ACCESS_KEY_ID: "test-access-key",
      AWS_SECRET_ACCESS_KEY: "test-secret-key",
    } as Bindings,
  );
  return { status: response.status, body: await response.json() };
}

function deletes() {
  return calls.filter((call) => call.startsWith("DELETE "));
}

function audits() {
  return db
    .query<
      {
        user_id: number;
        action: string;
        resource_type: string;
        resource_id: string;
        details: string;
      },
      []
    >("SELECT user_id, action, resource_type, resource_id, details FROM audit_log ORDER BY id")
    .all();
}

test("default dry run lists tags and an explicit tag includes its archive", async () => {
  tags.set("v1.0.0-pre", "b".repeat(40));
  expect(await call({})).toEqual({
    status: 200,
    body: { dataset_id: ID, dry_run: true, tags: [PLAN_TAG], archive: null },
  });
  expect(calls.some((call) => call.startsWith("HEAD "))).toBe(false);
  expect(await call({ tag: TAG })).toEqual({
    status: 200,
    body: { dataset_id: ID, dry_run: true, tags: [PLAN_TAG], archive: ARCHIVE },
  });
  expect(deletes()).toEqual([]);
  expect(audits()).toEqual([]);
});

test.each([
  { tag: TAG, dry_run: false },
  { reason: APPLY.reason, dry_run: false },
  { tag: "1.0.0" },
])("invalid request %j makes no external call", async (body) => {
  expect((await call(body)).status).toBe(400);
  expect(calls).toEqual([]);
});

test("unknown dataset returns 404 before any external read", async () => {
  expect(await call(APPLY, "nm099900")).toEqual({
    status: 404,
    body: { error: "dataset_not_found" },
  });
  expect(calls).toEqual([]);
});

test("member cannot apply", async () => {
  const memberKey = "version-tag-test-member-key-0123456789abcdef";
  await seedUser(db, "version-tag-member", "member", memberKey);
  expect((await call(APPLY, ID, memberKey)).status).toBe(403);
  expect(calls).toEqual([]);
});

test("apply deletes release, tag and archive in order and audits each apply", async () => {
  const stages = { release: "deleted", tag: "deleted", archive: "deleted" };
  expect(await call(APPLY)).toEqual({
    status: 200,
    body: { dataset_id: ID, dry_run: false, tags: [PLAN_TAG], archive: ARCHIVE, stages },
  });
  expect(deletes()).toEqual([
    "DELETE /releases/77",
    `DELETE /git/refs/tags/${TAG}`,
    "DELETE archive",
  ]);
  expect([releases.size, tags.size, archives.size]).toEqual([0, 0, 0]);
  const [audit] = audits();
  expect(audits()).toHaveLength(1);
  expect(audit).toMatchObject({
    user_id: actor,
    action: "version_tag_deleted",
    resource_type: "dataset",
    resource_id: ID,
  });
  expect(JSON.parse(audit.details)).toEqual({
    ...PLAN_TAG,
    reason: APPLY.reason,
    archive_key: KEY,
    stages,
  });

  expect(await call(APPLY)).toMatchObject({
    status: 200,
    body: { stages: { release: "absent", tag: "absent", archive: "absent" } },
  });
  expect(deletes()).toHaveLength(3);
  expect(audits()).toHaveLength(2);
});

test.each([
  ["public", "UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?"],
  [
    "first_published",
    "UPDATE datasets SET first_published_at = datetime('now') WHERE dataset_id = ?",
  ],
  ["withdrawn", "UPDATE datasets SET withdrawn_at = datetime('now') WHERE dataset_id = ?"],
  ["concept_doi", "UPDATE datasets SET concept_doi = '10.82901/test.concept' WHERE dataset_id = ?"],
  [
    "version_doi",
    "UPDATE datasets SET latest_version_doi = '10.82901/test.version' WHERE dataset_id = ?",
  ],
  [
    "version_row",
    "INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', '10.82901/test.version')",
  ],
  [
    "manifest_job",
    "INSERT INTO manifest_jobs (dataset_id, version, nonce) VALUES (?, '1.0.0', 'delete-test')",
  ],
  [
    "publication_record",
    "INSERT INTO publication_requests (dataset_id, status, requested_by) VALUES (?, 'published', (SELECT owner_user_id FROM datasets WHERE dataset_id = ?1))",
  ],
  [
    "publication_record",
    "INSERT INTO publication_requests (dataset_id, status, requested_by, unpublished_at) VALUES (?, 'denied', (SELECT owner_user_id FROM datasets WHERE dataset_id = ?1), datetime('now'))",
  ],
])("refuses apply with %s evidence", async (word, sql) => {
  db.run(sql, [ID]);
  expect(await call(APPLY)).toEqual({
    status: 409,
    body: { error: "dataset_published", evidence: [word] },
  });
  expect(calls).toEqual([]);
});

test("refuses apply when a request is approving", async () => {
  db.run(
    "INSERT INTO publication_requests (dataset_id, requested_by, status) VALUES (?, ?, 'approving')",
    [ID, actor],
  );
  expect(await call(APPLY)).toEqual({ status: 409, body: { error: "publication_underway" } });
  expect(calls).toEqual([]);
});

test("rechecks facts before the first delete after the preflight", async () => {
  // The last preflight read succeeds, but publication starts while it is in flight.
  const handler = (req: Request) => {
    const response = githubResponse(req);
    if (req.url.endsWith(`/releases/tags/${TAG}`)) {
      db.run("UPDATE datasets SET first_published_at = datetime('now') WHERE dataset_id = ?", [ID]);
    }
    return response;
  };
  github.reload({ fetch: handler });
  expect(await call(APPLY)).toEqual({
    status: 409,
    body: {
      error: "dataset_published",
      evidence: ["first_published"],
      stages: { release: "not_run", tag: "not_run", archive: "not_run" },
    },
  });
  expect(deletes()).toEqual([]);
  expect(audits()).toHaveLength(1);
});

test("stops before deleting the tag if approval starts during release deletion", async () => {
  db.run(
    "INSERT INTO publication_requests (dataset_id, requested_by, status) VALUES (?, ?, 'requested')",
    [ID, actor],
  );
  afterReleaseDelete = () =>
    db.run("UPDATE publication_requests SET status = 'approving' WHERE dataset_id = ?", [ID]);
  const stages = { release: "deleted", tag: "not_run", archive: "not_run" };
  expect(await call(APPLY)).toEqual({
    status: 409,
    body: { error: "publication_underway", stages },
  });
  expect(deletes()).toEqual(["DELETE /releases/77"]);
  expect([tags.has(TAG), archives.has(KEY)]).toEqual([true, true]);
  expect(audits()).toHaveLength(1);
  expect(JSON.parse(audits()[0].details).stages).toEqual(stages);
});

test("rechecks facts before deleting the archive after deleting the tag", async () => {
  afterTagDelete = () =>
    db.run("UPDATE datasets SET first_published_at = datetime('now') WHERE dataset_id = ?", [ID]);
  expect(await call(APPLY)).toEqual({
    status: 409,
    body: {
      error: "dataset_published",
      evidence: ["first_published"],
      stages: { release: "deleted", tag: "deleted", archive: "not_run" },
    },
  });
  expect(archives.has(KEY)).toBe(true);
  expect(audits()).toHaveLength(1);
});

test("a failed tag deletion leaves the archive and a retry finishes", async () => {
  const callName = `DELETE /git/refs/tags/${TAG}`;
  forcedStatus.set(callName, 422);
  const stages = { release: "deleted", tag: "failed", archive: "not_run" };
  expect(await call(APPLY)).toMatchObject({
    status: 502,
    body: { stages, error: expect.stringContaining("422") },
  });
  expect(archives.has(KEY)).toBe(true);
  expect(audits()).toHaveLength(1);
  expect(JSON.parse(audits()[0].details).stages).toEqual(stages);
  forcedStatus.delete(callName);
  expect(await call(APPLY)).toMatchObject({
    status: 200,
    body: { stages: { release: "absent", tag: "deleted", archive: "deleted" } },
  });
  expect(archives.has(KEY)).toBe(false);
});

test.each([
  [`GET /releases/tags/${TAG}`, 500, "github_unreadable"],
  [`HEAD /${KEY}`, 403, "s3_unreadable"],
])("refuses apply if %s returns %i", async (path, code, error) => {
  forcedStatus.set(path, code);
  expect(await call(APPLY)).toMatchObject({
    status: 502,
    body: { error, detail: expect.stringContaining(`HTTP ${code}`) },
  });
  expect(deletes()).toEqual([]);
});

test("a redirected GitHub read returns 502 without following it or deleting anything", async () => {
  const releasePath = `/releases/tags/${TAG}`;
  const redirectTag = "v1.0.1";
  releases.set(redirectTag, 77);
  github.reload({
    fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname === REPO + releasePath) {
        calls.push(`GET ${releasePath}`);
        return new Response(null, {
          status: 302,
          headers: { Location: `${REPO}/releases/tags/${redirectTag}` },
        });
      }
      return githubResponse(req);
    },
  });

  expect(await call(APPLY)).toMatchObject({
    status: 502,
    body: { error: "github_unreadable", detail: expect.stringContaining("HTTP 302") },
  });
  expect(calls).toEqual([`GET /commits/refs/tags/${TAG}`, `GET ${releasePath}`]);
});

test("lists at most 20 matching version tags without a named tag", async () => {
  for (let version = 1; version <= 20; version++) tags.set(`v1.0.${version}`, COMMIT);
  expect(await call({})).toEqual({ status: 409, body: { error: "too_many_tags" } });
  expect(calls).toEqual(["GET /git/matching-refs/tags/v"]);
});
