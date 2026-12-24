import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Bindings } from "../src/types/bindings";
import { makeAdminWebhookApp } from "./helpers/admin-webhook-app";
import { freshDb, realD1 } from "./helpers/d1";
import { seedUser } from "./helpers/publication-review";

const ID = "nm001234";
const TOKEN = "test-release-on-merge";
const app = makeAdminWebhookApp();
let db: Database;
let owner: number;

beforeEach(async () => {
  db = freshDb();
  owner = await seedUser(db, "release-owner", "member", "test-release-owner-key");
});
afterEach(() => db.close(false));

function call(datasetId?: string, token: string | null = TOKEN) {
  const path = datasetId
    ? `/webhooks/release-on-merge?dataset_id=${datasetId}`
    : "/webhooks/release-on-merge";
  return app.request(path, { headers: token === null ? {} : { "X-Webhook-Token": token } }, {
    DB: realD1(db),
    NEMAR_WEBHOOK_TOKEN: TOKEN,
  } as Bindings);
}

function privateDataset() {
  db.run(
    "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility) VALUES (?, ?, ?, 'private')",
    [ID, "Release gate fixture", owner],
  );
}

async function expectVerdict(tagOnMerge: boolean) {
  const response = await call(ID);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ dataset_id: ID, tag_on_merge: tagOnMerge });
}

test.each([null, "incorrect"])("rejects invalid token %s", async (token) => {
  expect((await call(ID, token)).status).toBe(401);
});

test.each([undefined, "nm12"])("rejects invalid dataset_id %s before D1", async (id) => {
  db.close();
  expect((await call(id)).status).toBe(400);
});

test("absent row retains merge tagging", () => expectVerdict(true));

test("private row with no evidence skips merge tagging", async () => {
  privateDataset();
  await expectVerdict(false);
});

test("blank DOI values do not count as publication evidence", async () => {
  privateDataset();
  db.run("UPDATE datasets SET concept_doi = '', latest_version_doi = '   ' WHERE dataset_id = ?", [
    ID,
  ]);
  await expectVerdict(false);
});

test("approving alone skips merge tagging", async () => {
  privateDataset();
  db.run(
    "INSERT INTO publication_requests (dataset_id, requested_by, status) VALUES (?, ?, 'approving')",
    [ID, owner],
  );
  await expectVerdict(false);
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
    "INSERT INTO manifest_jobs (dataset_id, version, nonce) VALUES (?, '1.0.0', 'gate-test')",
  ],
  [
    "publication_record (published)",
    "INSERT INTO publication_requests (dataset_id, status, requested_by) VALUES (?, 'published', (SELECT owner_user_id FROM datasets WHERE dataset_id = ?1))",
  ],
  [
    "publication_record (unpublished_at)",
    "INSERT INTO publication_requests (dataset_id, status, requested_by, unpublished_at) VALUES (?, 'denied', (SELECT owner_user_id FROM datasets WHERE dataset_id = ?1), datetime('now'))",
  ],
])("tags when the only evidence is %s", async (_case, sql) => {
  privateDataset();
  db.run(sql, [ID]);
  await expectVerdict(true);
});

test("published dataset still tags its next version", async () => {
  privateDataset();
  db.run(
    "UPDATE datasets SET visibility = 'public', first_published_at = datetime('now') WHERE dataset_id = ?",
    [ID],
  );
  db.run(
    "INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', '10.82901/test.version')",
    [ID],
  );
  await expectVerdict(true);
});

test("a closed database returns 503", async () => {
  db.close();
  const response = await call(ID);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "Database unavailable" });
});
