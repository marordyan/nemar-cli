// CI TIER: unit-pure

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { registerZarrReadyRoutes } from "../src/routes/callbacks/zarr-ready.js";
import { runZarrStaleConversionSweep } from "../src/services/zarr-stale-conversion-sweep.js";
import type { Bindings } from "../src/types/bindings.js";
import { freshDb, realD1 } from "./helpers/d1.js";
import { installWorkersTimingSafeEqual } from "./helpers/workers-crypto.js";

installWorkersTimingSafeEqual();

const DATASET = "nm000901";
const TOKEN = "test-zarr-ready";
const START = "2026-12-01 00:00:00";
const NOW = new Date("2026-12-02T00:00:01Z");
const STAMP = "2026-12-02 00:00:01";

let db: Database;
let env: Bindings;
const app = new Hono<{ Bindings: Bindings }>();
registerZarrReadyRoutes(app);

beforeEach(() => {
  db = freshDb();
  env = { DB: realD1(db), NEMAR_WEBHOOK_TOKEN: TOKEN, ENVIRONMENT: "production" } as Bindings;
});

afterEach(() => db.close());

function seed(
  datasetId: string,
  status: "pending" | "ready" | "failed",
  stamps: Record<string, string | number> | null,
): void {
  db.query(
    `INSERT INTO datasets (
       dataset_id, name, owner_user_id, status, visibility, zarr_status, sweep_stamps,
       zarr_store_count, zarr_source_commit, zarr_index_etag, zarr_converted_at, zarr_pool_breaks
     ) VALUES (?, ?, -1, 'active', 'public', ?, ?, 7, 'previous-commit', 'previous-etag', ?, 2)`,
  ).run(datasetId, datasetId, status, stamps === null ? null : JSON.stringify(stamps), START);
}

function row(datasetId = DATASET) {
  return db
    .query<Record<string, unknown>, [string]>(
      `SELECT zarr_status, zarr_failed_at, zarr_errors, zarr_failure_count, zarr_deterministic,
              zarr_store_count, zarr_source_commit, zarr_index_etag, zarr_converted_at, zarr_pool_breaks,
              json_extract(zarr_data_failures, '$.last_error') AS last_error,
              json_extract(sweep_stamps, '$.zarr_converting_at') AS converting_at,
              json_extract(sweep_stamps, '$.zarr_requeue_at') AS requeue_at,
              json_extract(sweep_stamps, '$.zarr_silent_at') AS silent_at,
              json_extract(sweep_stamps, '$.zarr_silent_count') AS silent_count,
              json_extract(sweep_stamps, '$.recording_stats_at') AS recording_stats_at
       FROM datasets WHERE dataset_id = ?`,
    )
    .get(datasetId);
}

async function postCallback(body: Record<string, unknown>): Promise<void> {
  const response = await app.request(
    "/zarr-ready",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Token": TOKEN },
      body: JSON.stringify({ dataset_id: DATASET, ...body }),
    },
    env,
  );
  expect(response.status).toBe(200);
}

test("a converting callback stamps the start of each attempt", async () => {
  seed(DATASET, "ready", null);
  await postCallback({ status: "converting" });
  expect(row()).toMatchObject({
    zarr_status: "pending",
    converting_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
  });
  db.query(
    "UPDATE datasets SET sweep_stamps = json_set(sweep_stamps, '$.zarr_converting_at', ?) WHERE dataset_id = ?",
  ).run(START, DATASET);
  await postCallback({ status: "converting" });
  expect(row()?.converting_at).not.toBe(START);
});

test("a converting callback preserves the consecutive silent count", async () => {
  seed(DATASET, "failed", { zarr_silent_count: 2 });
  await postCallback({ status: "converting" });
  expect(row()).toMatchObject({ zarr_status: "pending", silent_count: 2 });
});

test("only pending conversions older than the cutoff fail and get one requeue", async () => {
  seed(DATASET, "pending", { zarr_converting_at: START });
  const controls = ["nm000902", "nm000903", "nm000904", "nm000905"];
  seed(controls[0], "pending", { zarr_converting_at: "2026-12-01 00:00:02" });
  seed(controls[1], "ready", { zarr_converting_at: START });
  seed(controls[2], "failed", { zarr_converting_at: START });
  seed(controls[3], "pending", { zarr_converting_at: "2026-12-01 00:00:01" });
  const before = controls.map(row);

  expect(await runZarrStaleConversionSweep(env, { now: NOW })).toEqual({
    seen: 0,
    failed: 1,
    requeued: 1,
  });
  expect(row()).toMatchObject({
    zarr_status: "failed",
    zarr_failed_at: STAMP,
    zarr_errors: 0,
    zarr_failure_count: 0,
    zarr_deterministic: 0,
    last_error: "conversion_silent",
    requeue_at: STAMP,
    silent_at: STAMP,
    silent_count: 1,
    zarr_store_count: 7,
    zarr_source_commit: "previous-commit",
    zarr_index_etag: "previous-etag",
    zarr_converted_at: START,
    zarr_pool_breaks: 2,
  });
  expect(controls.map(row)).toEqual(before);
  expect(await runZarrStaleConversionSweep(env, { now: NOW })).toEqual({
    seen: 0,
    failed: 0,
    requeued: 0,
  });
});

test("a pending row with no start gets a full window from first sight", async () => {
  seed(DATASET, "pending", null);
  expect(await runZarrStaleConversionSweep(env, { now: NOW })).toEqual({
    seen: 1,
    failed: 0,
    requeued: 0,
  });
  expect(row()).toMatchObject({ zarr_status: "pending", converting_at: STAMP });

  const nextDay = new Date("2026-12-03T00:00:02Z");
  expect(await runZarrStaleConversionSweep(env, { now: nextDay })).toEqual({
    seen: 0,
    failed: 1,
    requeued: 1,
  });
  expect(row()).toMatchObject({ zarr_status: "failed", last_error: "conversion_silent" });
});

test.each(["ready", "failed"] as const)(
  "a late %s callback wins and clears the sweep's request",
  async (status) => {
    seed(DATASET, "pending", { zarr_converting_at: START, recording_stats_at: START });
    await runZarrStaleConversionSweep(env, { now: NOW });
    const error = status === "failed" ? "would_remove_every_store" : null;
    await postCallback({ status, ...(error === null ? {} : { error }) });
    expect(row()).toMatchObject({
      zarr_status: status,
      last_error: error,
      requeue_at: null,
      silent_at: null,
      silent_count: null,
      recording_stats_at: status === "ready" ? null : START,
    });
  },
);

test("a late ready callback preserves a newer request from another writer", async () => {
  seed(DATASET, "pending", { zarr_converting_at: START });
  await runZarrStaleConversionSweep(env, { now: NOW });

  const pushed = "2026-12-02 12:00:00";
  db.query(
    "UPDATE datasets SET sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '$.zarr_requeue_at', ?) WHERE dataset_id = ?",
  ).run(pushed, DATASET);
  await postCallback({ status: "ready" });
  expect(row()).toMatchObject({
    zarr_status: "ready",
    requeue_at: pushed,
    silent_at: null,
    silent_count: null,
  });
});

test("the third consecutive silent conversion fails and gets a new requeue", async () => {
  seed(DATASET, "pending", {
    zarr_converting_at: START,
    zarr_requeue_at: START,
    zarr_silent_at: START,
    zarr_silent_count: 2,
  });
  expect(await runZarrStaleConversionSweep(env, { now: NOW })).toEqual({
    seen: 0,
    failed: 1,
    requeued: 1,
  });
  expect(row()).toMatchObject({
    zarr_status: "failed",
    zarr_failed_at: STAMP,
    last_error: "conversion_silent",
    requeue_at: STAMP,
    silent_at: STAMP,
    silent_count: 3,
  });
});

test("the fourth consecutive silent conversion fails without a new requeue", async () => {
  seed(DATASET, "pending", {
    zarr_converting_at: START,
    zarr_requeue_at: START,
    zarr_silent_at: START,
    zarr_silent_count: 3,
  });
  expect(await runZarrStaleConversionSweep(env, { now: NOW })).toEqual({
    seen: 0,
    failed: 1,
    requeued: 0,
  });
  expect(row()).toMatchObject({
    zarr_status: "failed",
    zarr_failed_at: STAMP,
    last_error: "conversion_silent",
    requeue_at: START,
    silent_at: STAMP,
    silent_count: 4,
  });
});

test("the sweep does not touch rows in development", async () => {
  seed(DATASET, "pending", { zarr_converting_at: START });
  seed("nm000902", "pending", null);
  const before = [row(), row("nm000902")];
  expect(
    await runZarrStaleConversionSweep({ ...env, ENVIRONMENT: "development" }, { now: NOW }),
  ).toBeNull();
  expect([row(), row("nm000902")]).toEqual(before);
});
