/**
 * `search_datasets` through the MCP route, one filter at a time (#1436).
 *
 * Every other suite that touches this tool either calls it with one filter or
 * counts the filters it was given. This one asserts, for EVERY filter the tool
 * declares (the ten bespoke ones and the twenty declared facets), that sending
 * the parameter over `tools/call` narrows the result to EXACTLY the expected
 * rows, on both code paths:
 *
 *  - without `query`, the tool builds its SQL inline from the options bag;
 *  - with `query`, `executeDatasetSearch` applies the same bag inside its
 *    tiers, each of which calls `buildDatasetFilterClauses` independently.
 *
 * A filter could work on one path and not the other, so each case runs both.
 * Each case seeds three public rows: HIT (matches), MISS (carries a populated
 * value that does not match) and UNKNOWN (the column is genuinely NULL). The
 * result set is asserted with `toEqual`, never `toContain`: a filter dropped
 * from the options bag returns a superset and must FAIL here. The UNKNOWN row
 * is what lets `include_unknown` be told apart from "no filter at all": a MISS
 * row with a populated, non-matching value cannot distinguish widening from a
 * no-op.
 *
 * The facet cases are checked for completeness against `FACETS`, so a facet
 * added to `shared/facets.ts` without a case here fails this file instead of
 * shipping untested on the one surface a model calls.
 *
 * Driven through `createMcpRoutes()` against a real bun:sqlite-backed D1
 * (`freshDb`), no mocks.
 *
 * CI TIER: unit-pure. Hermetic: an in-process Worker over a local database.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { FACETS } from "../../shared/facets";
import { createMcpRoutes } from "../src/routes/mcp";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

type App = Hono<{ Bindings: Bindings }>;
type Cols = Record<string, string | number | null>;

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function env(db: Database): Bindings {
  return { DB: realD1(db), ENVIRONMENT: "development" } as unknown as Bindings;
}

function insertDataset(db: Database, datasetId: string, cols: Cols): void {
  const merged: Cols = {
    owner_user_id: -1,
    visibility: "public",
    status: "active",
    is_sandbox: 0,
    ...cols,
  };
  const keys = Object.keys(merged);
  db.query(
    `INSERT INTO datasets (dataset_id, ${keys.join(", ")}) VALUES (?, ${keys.map(() => "?").join(", ")})`,
  ).run(datasetId, ...(keys.map((k) => merged[k]) as never[]));
}

interface ToolResult {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent?: { results: Array<{ dataset_id: string }>; count: number; note?: string };
}

let nextRpcId = 1;

/** One `tools/call search_datasets` over the real route; the HTTP status is
 *  asserted here because a rejected filter must be an in-band tool error (HTTP
 *  200, `isError: true`), never a JSON-RPC protocol error. */
async function search(app: App, db: Database, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "search_datasets",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method: "tools/call",
        params: {
          name: "search_datasets",
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
    env(db),
    ctx,
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const body = JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text) as {
    error?: unknown;
    result: ToolResult;
  };
  expect(body.error).toBeUndefined();
  return body.result;
}

async function ids(app: App, db: Database, args: Record<string, unknown>): Promise<string[]> {
  const result = await search(app, db, args);
  expect(result.isError, result.content?.[0]?.text).not.toBe(true);
  return (result.structuredContent?.results ?? []).map((r) => r.dataset_id).sort();
}

const HIT = "nm700001";
const MISS = "nm700002";
const UNKNOWN = "nm700003";

/** Every row's name carries this word, so one `query` reaches all three
 *  through the FTS tier, and the filter alone decides which come back. */
const QUERY = "Wiring";

interface FilterCase {
  /** The wire parameter, as the model sends it. */
  param: string;
  /** What is sent for it. */
  value: string | number | boolean;
  /** Columns that make a row match. */
  hit: Cols;
  /** Columns that give a row a populated value that does not match. */
  miss: Cols;
  /** The UNKNOWN row has NULL in every column `hit` sets. False for a filter
   *  that has no unknown state (`include_unknown` never widens it). */
  hasUnknownState: boolean;
}

/** A bespoke filter: no NULL-widening, because `include_unknown` widens facets only. */
function bespoke(
  param: string,
  value: string | number | boolean,
  hit: Cols,
  miss: Cols,
): FilterCase {
  return { param, value, hit, miss, hasUnknownState: false };
}

function facet(param: string, value: string, hit: Cols, miss: Cols): FilterCase {
  return { param, value, hit, miss, hasUnknownState: true };
}

const BESPOKE_CASES: FilterCase[] = [
  bespoke("modality", "eeg", { modalities: "eeg" }, { modalities: "meg" }),
  bespoke("task", "rest", { tasks: "rest" }, { tasks: "faces" }),
  bespoke("has_hed", true, { has_hed: 1 }, { has_hed: 0 }),
  bespoke(
    "has_zarr",
    true,
    { zarr_status: "ready", zarr_store_count: 2 },
    { zarr_status: "pending", zarr_store_count: 0 },
  ),
  bespoke(
    "has_zarr_verified",
    true,
    {
      zarr_status: "ready",
      zarr_store_count: 2,
      // Flat key: the JSON path is `$.zarr_verify_status`, and a nested shape
      // silently matches nothing.
      sweep_stamps: '{"zarr_verify_status":"verified"}',
    },
    // Converted but not verified: proves the narrowing OVER has_zarr.
    {
      zarr_status: "ready",
      zarr_store_count: 2,
      sweep_stamps: '{"zarr_verify_status":"failed"}',
    },
  ),
  bespoke("author", "Lovelace", { authors: "Ada Lovelace" }, { authors: "Grace Hopper" }),
  bespoke("has_doi", true, { concept_doi: "10.5072/FK2wiring001" }, { concept_doi: null }),
  bespoke("data_complete", true, { data_complete: 1 }, { data_complete: 0 }),
  bespoke(
    "recent",
    30,
    {
      created_at: new Date(Date.now() - 2 * 86_400_000)
        .toISOString()
        .slice(0, 19)
        .replace("T", " "),
    },
    { created_at: "2020-01-01 00:00:00" },
  ),
  bespoke(
    "license",
    "public",
    { license: "CC0-1.0", license_tier: "public" },
    {
      license: "CC-BY-NC-ND-4.0",
      license_tier: "noderiv",
    },
  ),
];

const FACET_CASES: FilterCase[] = [
  facet("subjects", "1..5", { subject_count: 3 }, { subject_count: 50 }),
  facet(
    "channels",
    "60..70",
    { channel_count_min: 64, channel_count_max: 64 },
    { channel_count_min: 128, channel_count_max: 128 },
  ),
  facet("sessions", "2..3", { sessions_count: 2 }, { sessions_count: 9 }),
  facet("size", "1gb..2gb", { file_size: 1_610_612_736 }, { file_size: 9_000_000_000 }),
  facet("files", "10..20", { total_files: 15 }, { total_files: 500 }),
  // Derived from two NOT NULL DEFAULT 0 addends, so there is no unknown state.
  {
    param: "citations",
    value: "5..10",
    hit: { num_dataset_citations: 3, num_datapaper_citations: 3 },
    miss: { num_dataset_citations: 0, num_datapaper_citations: 0 },
    hasUnknownState: false,
  },
  facet(
    "duration",
    "1h..2h",
    { total_recording_duration: 5400 },
    { total_recording_duration: 90_000 },
  ),
  facet(
    "recording_length",
    "30m..2h",
    { recording_duration_min: 3600, recording_duration_max: 5400 },
    { recording_duration_min: 90_000, recording_duration_max: 100_000 },
  ),
  facet("recordings", "4..8", { recording_count: 6 }, { recording_count: 100 }),
  facet("unavailable", "1..3", { recordings_unavailable: 2 }, { recordings_unavailable: 40 }),
  facet("age", "20..30", { age_min: 22, age_max: 28 }, { age_min: 60, age_max: 70 }),
  facet("rate", "250..512", { sampling_frequency: 256 }, { sampling_frequency: 1000 }),
  facet("powerline", "50", { power_line_frequency: 50 }, { power_line_frequency: 60 }),
  facet("reference", "cz", { eeg_reference: "Cz" }, { eeg_reference: "linked mastoids" }),
  facet("placement", "10-20", { placement_scheme: "10-20 system" }, { placement_scheme: "custom" }),
  facet(
    "electrode_system",
    "10-10",
    { electrode_system: "10-10" },
    { electrode_system: "biosemi" },
  ),
  facet("source", "openneuro", { source: "openneuro" }, { source: "gin" }),
  facet("zarr", "ready", { zarr_status: "ready" }, { zarr_status: "failed" }),
  facet("bids_version", "1.9", { bids_version: "1.9.0" }, { bids_version: "1.10.0" }),
  facet("hed_version", "8.3", { hed_version: "8.3.0" }, { hed_version: "8.2.0" }),
];

/** The UNKNOWN row: the same columns as the HIT row, explicitly NULL, so a
 *  column with a non-NULL default cannot make the row "known". */
function nullsFor(hit: Cols): Cols {
  return Object.fromEntries(Object.keys(hit).map((k) => [k, null]));
}

describe("search_datasets filter cases cover the whole declared surface", () => {
  test("every declared facet has a case", () => {
    const covered = new Set(FACET_CASES.map((c) => c.param));
    expect(FACETS.map((f) => f.queryParam).filter((p) => !covered.has(p))).toEqual([]);
    expect(FACET_CASES.length).toBe(FACETS.length);
  });

  test("the ten bespoke narrowing filters each have a case", () => {
    expect(BESPOKE_CASES.map((c) => c.param).sort()).toEqual(
      [
        "author",
        "data_complete",
        "has_doi",
        "has_hed",
        "has_zarr",
        "has_zarr_verified",
        "license",
        "modality",
        "recent",
        "task",
      ].sort(),
    );
  });
});

describe("search_datasets: each filter narrows to exactly the expected rows", () => {
  let db: Database;
  let app: App;

  beforeEach(() => {
    db = freshDb();
    app = createMcpRoutes();
  });

  function seed(c: FilterCase): void {
    insertDataset(db, HIT, { name: `Hit ${QUERY} Fixture`, ...c.hit });
    insertDataset(db, MISS, { name: `Miss ${QUERY} Fixture`, ...c.miss });
    insertDataset(db, UNKNOWN, {
      name: `Unknown ${QUERY} Fixture`,
      // A facet's UNKNOWN row is NULL where the HIT row has a value. A bespoke
      // filter has no unknown state, so its third row is a second non-match
      // (a bare row would take column defaults, and `created_at` defaults to
      // now, which `recent` rightly counts).
      ...(c.hasUnknownState ? nullsFor(c.hit) : c.miss),
    });
  }

  for (const c of [...BESPOKE_CASES, ...FACET_CASES]) {
    // The UNKNOWN row (NULL where the HIT row has a value) is left out by
    // default, for a bespoke filter and a facet alike; only include_unknown
    // admits it, and only for a facet.
    const withoutQuery = (extra: Record<string, unknown> = {}) => ({
      [c.param]: c.value,
      ...extra,
    });
    const withQuery = (extra: Record<string, unknown> = {}) => ({
      query: QUERY,
      [c.param]: c.value,
      ...extra,
    });

    test(`${c.param}: no query narrows to the matching row only`, async () => {
      seed(c);
      // Control: with no filter the call returns all three, so the filter below
      // is what removed rows.
      expect(await ids(app, db, {})).toEqual([HIT, MISS, UNKNOWN]);
      expect(await ids(app, db, withoutQuery())).toEqual([HIT]);
    });

    test(`${c.param}: with a query narrows to the matching row only`, async () => {
      seed(c);
      expect(await ids(app, db, { query: QUERY })).toEqual([HIT, MISS, UNKNOWN]);
      expect(await ids(app, db, withQuery())).toEqual([HIT]);
    });

    if (c.hasUnknownState) {
      test(`${c.param}: include_unknown admits the NULL row, on both paths`, async () => {
        seed(c);
        expect(await ids(app, db, withoutQuery({ include_unknown: true }))).toEqual([HIT, UNKNOWN]);
        expect(await ids(app, db, withQuery({ include_unknown: true }))).toEqual([HIT, UNKNOWN]);
      });
    }
  }

  test("has_zarr_verified is a strict narrowing of has_zarr", async () => {
    const c = BESPOKE_CASES.find((x) => x.param === "has_zarr_verified") as FilterCase;
    seed(c);
    // MISS (and the third row, a copy of it) is converted but its stamp says
    // failed: has_zarr keeps both, the verified filter must drop both.
    expect(await ids(app, db, { has_zarr: true })).toEqual([HIT, MISS, UNKNOWN]);
    expect(await ids(app, db, { has_zarr_verified: true })).toEqual([HIT]);
  });

  test("two filters combine with AND, on both paths", async () => {
    insertDataset(db, HIT, { name: `Hit ${QUERY}`, modalities: "eeg", subject_count: 3 });
    insertDataset(db, MISS, { name: `Miss ${QUERY}`, modalities: "eeg", subject_count: 50 });
    insertDataset(db, UNKNOWN, { name: `Other ${QUERY}`, modalities: "meg", subject_count: 3 });
    const args = { modality: "eeg", subjects: "1..5" };
    expect(await ids(app, db, args)).toEqual([HIT]);
    expect(await ids(app, db, { query: QUERY, ...args })).toEqual([HIT]);
  });
});

describe("search_datasets: the exact-id tier applies facet filters", () => {
  let db: Database;
  let app: App;

  beforeEach(() => {
    db = freshDb();
    app = createMcpRoutes();
    insertDataset(db, HIT, { name: "Twenty Subject Dataset", subject_count: 20 });
  });

  test("an id query alone returns the dataset (control)", async () => {
    expect(await ids(app, db, { query: HIT })).toEqual([HIT]);
  });

  test("an id query whose facet does not match returns nothing", async () => {
    const result = await search(app, db, { query: HIT, subjects: "1..5" });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.results).toEqual([]);
    expect(result.structuredContent?.count).toBe(0);
  });

  test("an id query whose facet matches returns the dataset", async () => {
    expect(await ids(app, db, { query: HIT, subjects: "15..25" })).toEqual([HIT]);
  });
});

describe("search_datasets: a rejected filter answers in band, not as a protocol error", () => {
  let db: Database;
  let app: App;

  beforeEach(() => {
    db = freshDb();
    app = createMcpRoutes();
    insertDataset(db, HIT, { name: `Hit ${QUERY}`, subject_count: 3 });
  });

  test("a malformed range is a tool error naming the offending token", async () => {
    const result = await search(app, db, { subjects: "lots" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("lots");
    expect(result.content[0].text).toContain("not accepted");
  });

  test("the same rejection holds with a query present", async () => {
    const result = await search(app, db, { query: QUERY, subjects: "lots" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("lots");
  });

  test("a bad enum token is a tool error that keeps the allowed vocabulary", async () => {
    const result = await search(app, db, { electrode_system: "nope" });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain("nope");
    // The enum parser's own vocabulary must survive the wrapper: a model that
    // is told only "not a number" cannot correct a token.
    for (const allowed of ["10-05", "10-10", "10-20", "biosemi", "egi-geodesic", "other"]) {
      expect(text).toContain(allowed);
    }
  });

  test("the enum rejection does not claim that version facets reject tokens", async () => {
    // A version facet takes any prefix and never rejects, so a sentence saying
    // "enum and version facets take a declared token" tells the model something
    // false about the second kind.
    const result = await search(app, db, { powerline: "55" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain("version facets");
  });

  test("a malformed value is reported ahead of an otherwise valid call, and nothing is returned", async () => {
    const result = await search(app, db, { modality: "eeg", subjects: "1..x" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});
