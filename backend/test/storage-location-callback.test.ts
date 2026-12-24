/**
 * GET /webhooks/storage-location/:dataset_id: where a job outside the Worker asks for a dataset's
 * storage (ADR 0194, #3320). Real SQLite with every migration, the real Worker entry point, and the
 * roots written out here rather than taken from the module under test.
 *
 * CI TIER: unit-pure. Offline.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import worker from "../src/index";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { seedUser } from "./helpers/publication-review";

const ID = "nm001234";
const TOKEN = "test-storage-location";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
let db: Database;

beforeEach(async () => {
  db = freshDb();
  const owner = await seedUser(db, "storage-owner", "member", "test-storage-owner-key");
  db.run(
    "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility) VALUES (?, ?, ?, 'private')",
    [ID, "Storage location fixture", owner],
  );
});
afterEach(() => db.close(false));

async function ask(id: string, token: string | null = TOKEN, mount = ""): Promise<Response> {
  return worker.fetch(
    new Request(`https://api.nemar.org${mount}/webhooks/storage-location/${id}`, {
      headers: token === null ? {} : { "X-Webhook-Token": token },
    }),
    { DB: realD1(db), NEMAR_WEBHOOK_TOKEN: TOKEN } as unknown as Bindings,
    ctx,
  );
}

function setLocation(location: string) {
  // The column's CHECK keeps an unknown value out; a later schema may know one this code does not.
  db.run("PRAGMA ignore_check_constraints = ON");
  db.run("UPDATE datasets SET storage_location = ? WHERE dataset_id = ?", [location, ID]);
}

for (const mount of ["", "/nemar"]) {
  test.each([
    ["public", `${ID}/`],
    ["prepublish", `prepublish/${ID}/`],
    ["promoting", `prepublish/${ID}/`],
  ])(`${mount || "/"}: a %s dataset is at %s, whatever its visibility`, async (location, root) => {
    setLocation(location);
    const response = await ask(ID, TOKEN, mount);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ dataset_id: ID, location, root });
  });
}

test.each([null, "incorrect", ""])("token %p is refused", async (token) => {
  const response = await ask(ID, token);
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain(`${ID}/`);
});

test("no row is a 404, and never an answer about `<id>/`", async () => {
  const response = await ask("nm001235");
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Dataset not found" });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

test.each(["nm12", "nm0012345", "NM001234", "prepublish", "nm001234%2F..", "nm900001"])(
  "malformed id %s is a 400 before D1",
  async (id) => {
    db.close();
    expect((await ask(id)).status).toBe(400);
  },
);

test("a location this code does not know is an error, not the public root", async () => {
  setLocation("elsewhere");
  const response = await ask(ID);
  expect(response.status).toBe(500);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(Object.keys((await response.json()) as object)).toEqual(["error"]);
});

test("a closed database is a 503", async () => {
  db.close();
  const response = await ask(ID);
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});
