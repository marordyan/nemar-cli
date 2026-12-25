/**
 * CI TIER: unit-pure
 *
 * #1056: removing the malformed-tally log fails the invalid and missing count
 * cases. Removing the unreadable-archive log fails the positive unreadable count.
 */

import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { registerArchiveReadyRoutes } from "../src/routes/callbacks/archive-ready";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";

const ID = "nm000284";
const TOKEN = "test-webhook-token";

function seedArchive(db: Database): void {
  db.run(`INSERT INTO users (id, username, email, github_username, status)
          VALUES (1, 'alice', 'alice@example.org', 'alice', 'approved')`);
  db.run(
    `INSERT INTO datasets (dataset_id, owner_user_id, name, visibility, is_sandbox,
                           archive_complete, archive_absent_files, archive_declared_files, archive_size)
     VALUES (?, 1, ?, 'public', 0, 1, 0, 10, 100)`,
    [ID, ID],
  );
}

async function readyAnomalies(db: Database, counts: Record<string, unknown>): Promise<string[]> {
  seedArchive(db);
  const app = new Hono<{ Bindings: Bindings }>();
  registerArchiveReadyRoutes(app);
  const lines = await logged(async () => {
    const res = await app.request(
      "/archive-ready",
      {
        method: "POST",
        headers: { "content-type": "application/json", "X-Webhook-Token": TOKEN },
        body: JSON.stringify({ dataset_id: ID, status: "ready", ...counts }),
      },
      { DB: realD1(db), NEMAR_WEBHOOK_TOKEN: TOKEN } as Bindings,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });
  return lines.filter((line) => line.includes("ANOMALY"));
}

function malformedTallyLog(problem: string): string {
  return `[archive-ready] ANOMALY dataset=${ID}: completeness tally violates the all-or-nothing contract (${problem}); columns keep the PREVIOUS build's verdict while archive_checked_at advances`;
}

test("an invalid count logs the anomaly and keeps the completeness verdict as size and check time advance", async () => {
  using db = freshDb();
  const anomalies = await readyAnomalies(db, {
    size: 200,
    absent: 0,
    unreadable: "three",
    declared: 12,
  });

  expect(anomalies).toEqual([malformedTallyLog("unreadable")]);
  expect(
    db
      .query(
        `SELECT archive_complete, archive_size,
              json_extract(sweep_stamps, '$.archive_checked_at') AS checked_at
       FROM datasets WHERE dataset_id = ?`,
      )
      .get(ID),
  ).toEqual({
    archive_complete: 1,
    archive_size: 200,
    checked_at: expect.any(String),
  });
});

test("a partial tally names each missing count", async () => {
  using db = freshDb();
  expect(await readyAnomalies(db, { absent: 0 })).toEqual([
    malformedTallyLog("unreadable missing, declared missing"),
  ]);
});

test("a ready archive with unreadable files logs the anomaly and is recorded as incomplete", async () => {
  using db = freshDb();
  expect(await readyAnomalies(db, { absent: 0, unreadable: 2, declared: 5 })).toEqual([
    `[archive-ready] ANOMALY dataset=${ID}: status=ready with unreadable=2; the build should have failed and deleted the zip`,
  ]);
  expect(db.query("SELECT archive_complete FROM datasets WHERE dataset_id = ?").get(ID)).toEqual({
    archive_complete: 0,
  });
});

test("a complete tally with no unreadable files logs no anomaly", async () => {
  using db = freshDb();
  expect(await readyAnomalies(db, { absent: 0, unreadable: 0, declared: 5 })).toEqual([]);
});
