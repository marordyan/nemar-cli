/**
 * D1 bills the rows a statement reads. With an index on `dataset_id` and one on `status`, SQLite answers
 * `dataset_id = x AND status = 'published'` by status, and reads every published request for each dataset.
 * Every statement here is the one the service sends, taken as it sends it, on the production schema: its plan
 * names the dataset's index, and its answer is the one it gives without the `+` that keeps the plan there.
 *
 * CI TIER: unit-pure. Offline: a service is stopped at the statement that is looked at.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { IMPORTER_HOLD_PREFIX, importerHeld } from "../src/services/import-auto-ack";
import { runImportRecovery } from "../src/services/import-recovery";
import { sweepHeldImports } from "../src/services/import-release";
import { beginMove, copiesOf, forgetCopies, readCandidate } from "../src/services/migration-record";
import {
  PUBLISH_METRICS_MIRRORS_SQL,
  PUBLISH_METRICS_SOURCE_ROWS_SQL,
} from "../src/services/publish-metrics";
import { unpublishDataset } from "../src/services/unpublish";
import type { Bindings } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";

let db: Database;

const planOf = (sql: string): string[] =>
  db
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((row) => row.detail);

/** The statement with `part` that `run` sends; nothing after it is run. */
async function sentBy(part: string, run: (d1: D1Database) => Promise<unknown>): Promise<string> {
  let sent: string | undefined;
  const d1 = interceptingD1(realD1(db), (sql) => {
    if (!sql.includes(part)) return;
    sent = sql;
    throw new Error("stopped at the statement that is looked at");
  });
  await run(d1).catch(() => {});
  if (sent === undefined) throw new Error(`no statement with "${part}" was sent`);
  return sent;
}

const HOLD = `${IMPORTER_HOLD_PREFIX} a finding`;

/** Three datasets with several requests each, and one with none. */
beforeEach(() => {
  db = freshDb();
  db.run(
    `INSERT INTO users (id, username, email, password_hash, status, role, email_verified)
     VALUES (900, 'rows', 'rows@example.org', 'x', 'approved', 'user', 1)`,
  );
  for (const n of [1, 2, 3, 4]) {
    db.run(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, source, source_id, visibility, status)
       VALUES (?, ?, 900, 'openneuro', ?, 'private', 'active')`,
      [`on00000${n}`, `mirror ${n}`, `ds00000${n}`],
    );
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, status, attempt_started_at, data_verified_commit)
       VALUES (?, 'openneuro', ?, 'complete', '2026-02-01 00:00:00', ?)`,
      [`on00000${n}`, `ds00000${n}`, "a".repeat(40)],
    );
  }
  const request = (
    dataset: string,
    status: string,
    requested: string,
    approved: string | null = null,
    reason: string | null = null,
  ) =>
    db.run(
      `INSERT INTO publication_requests
         (dataset_id, requested_by, status, requested_at, approved_at, denied_reason, identifier_screen_status)
       VALUES (?, 900, ?, ?, ?, ?, 'clean')`,
      [dataset, status, requested, approved, reason],
    );
  request("on000001", "denied", "2026-01-01 00:00:00", null, HOLD);
  request("on000001", "published", "2026-02-02 00:00:00", "2026-02-05 00:00:00");
  request("on000001", "published", "2026-02-03 00:00:00", "2026-02-04 00:00:00");
  request("on000001", "requested", "2026-02-06 00:00:00");
  request("on000002", "denied", "2026-02-02 00:00:00", null, HOLD);
  request("on000002", "denied", "2026-02-03 00:00:00", null, "a person's reason");
  request("on000002", "requested", "2026-02-04 00:00:00");
  request("on000003", "denied", "2026-01-01 00:00:00", null, HOLD);
  request("on000003", "requested", "2026-02-02 00:00:00");
});

describe("requests of one dataset with one status", () => {
  const production = (DB: D1Database) => ({ DB, ENVIRONMENT: "production" }) as Bindings;
  const statements: [string, string, () => Promise<string>, unknown[], unknown[]][] = [
    [
      "the mirrors of the publish metrics",
      "pr",
      async () => PUBLISH_METRICS_MIRRORS_SQL,
      [],
      [
        { dataset_id: "on000001", approved_at: "2026-02-04 00:00:00" },
        { dataset_id: "on000002", approved_at: null },
        { dataset_id: "on000003", approved_at: null },
        { dataset_id: "on000004", approved_at: null },
      ],
    ],
    [
      "the source rows of the publish metrics",
      "pr",
      async () => PUBLISH_METRICS_SOURCE_ROWS_SQL,
      [],
      [
        { dataset_id: "on000001", published: 1 },
        { dataset_id: "on000002", published: 0 },
        { dataset_id: "on000003", published: 0 },
        { dataset_id: "on000004", published: 0 },
      ],
    ],
    [
      "whether a dataset was ever published",
      "pr",
      () => sentBy("AS ever_published", (d1) => readCandidate(d1, "on000001")),
      ["on000001"],
      [{ dataset_id: "on000001", ever_published: 1, request: "requested" }],
    ],
    [
      "the facts of an import's recovery",
      "pr",
      () => sentBy("AS version_count", (d1) => runImportRecovery(d1, production(d1), "on000001")),
      ["on000001"],
      [{ published: 1 }],
    ],
    [
      "whether the importer held a dataset",
      "pr",
      () => sentBy("AS held", (d1) => importerHeld(d1, "on000002")),
      ["on000002", IMPORTER_HOLD_PREFIX],
      [{ held: 1 }],
    ],
    [
      "the requests the release sweep tries",
      "h",
      () => sentBy("publication_requests h", (d1) => sweepHeldImports(production(d1))),
      [50],
      [
        { id: 9, dataset_id: "on000003" },
        { id: 4, dataset_id: "on000001" },
      ],
    ],
  ];

  test.each(statements)("%s", async (_, alias, statement, binds, expected) => {
    const sql = await statement();
    const plan = planOf(sql);
    expect(plan).toContain(`SEARCH ${alias} USING INDEX idx_pub_req_dataset (dataset_id=?)`);
    if (alias === "pr") expect(plan.join("\n")).not.toContain("idx_pub_req_status");
    else expect(plan.join("\n")).not.toContain("SEARCH h USING INDEX idx_pub_req_status");

    const before = sql.replaceAll(/\+(?=(pr|h)\.status)/g, "");
    expect(before).not.toBe(sql);
    const rows = db.query(sql).all(...(binds as never[]));
    expect(rows).toEqual(db.query(before).all(...(binds as never[])));
    expect(rows).toMatchObject(expected as object[]);
    expect(rows).toHaveLength(expected.length);
  });

  test("the live requests of a dataset that is unpublished", async () => {
    const sql = await sentBy("unpublished_at IS NULL", (d1) =>
      unpublishDataset(production(d1), "on000001", "a reason"),
    );
    expect(planOf(sql)).toEqual([
      "SEARCH publication_requests USING INDEX idx_pub_req_dataset (dataset_id=?)",
    ]);
    const before = sql.replace("+status", "status");
    expect(planOf(before).join()).toContain("idx_pub_req_status");
    expect(db.query(sql).all("on000001")).toEqual(db.query(before).all("on000001"));
  });
});

describe("the copies a move has named", () => {
  const files = [
    { name: "a", etag: "1" },
    { name: "b", etag: "2" },
  ];
  const named = () =>
    db
      .query<{ dataset_id: string; n: number }, []>(
        "SELECT dataset_id, COUNT(*) AS n FROM dataset_migration_copies GROUP BY 1 ORDER BY 1",
      )
      .all();

  test.each([true, false])("are forgotten by the run, only after a change: %p", async (changed) => {
    const d1 = realD1(db);
    for (const id of ["on000001", "on000002"]) {
      db.run(
        "INSERT INTO dataset_migrations (dataset_id, run_id, started_at) VALUES (?, 'run-' || ?, datetime('now'))",
        [id, id],
      );
      await copiesOf(d1, id).remember(files);
    }
    let sent = "";
    const watched = interceptingD1(
      d1,
      () => {},
      (batch) => {
        sent = batch.at(-1)?.sql ?? "";
      },
    );
    const [, forgotten] = await watched.batch([
      watched
        .prepare("UPDATE dataset_migrations SET emptied_at = datetime('now') WHERE dataset_id = ?")
        .bind(changed ? "on000001" : "nm000000"),
      forgetCopies(watched, "on000001"),
    ]);
    expect(named()).toEqual([
      ...(changed ? [] : [{ dataset_id: "on000001", n: 2 }]),
      { dataset_id: "on000002", n: 2 },
    ]);
    if (changed) expect(forgotten?.meta.changes).toBe(2);
    expect(planOf(sent)).toContain("SEARCH dataset_migration_copies USING PRIMARY KEY (run_id=?)");
  });

  test("are found by the run when a move begins again after it was taken back", async () => {
    let sent = "";
    const watched = interceptingD1(
      realD1(db),
      () => {},
      (batch) => {
        sent = batch.find(({ sql }) => sql.includes("rolled_back_at IS NOT NULL"))?.sql ?? "";
      },
    );
    await beginMove(watched, { userId: 900 }, "on000002", null);
    expect(planOf(sent)).toContain("SEARCH dataset_migration_copies USING PRIMARY KEY (run_id=?)");
  });
});
