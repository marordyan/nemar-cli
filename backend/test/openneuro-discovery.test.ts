/**
 * Epic #775 Phase 1 — OpenNeuro discovery + NEMAR dedup data layer.
 *
 * No mocks: the pure functions (modality filter, page parser, set-diff, status
 * bucketing) are tested directly, and the two dedup queries run against a real
 * bun:sqlite database built from the migrations.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTIVE_IMPORTS_QUERY,
  type DiscoveredDataset,
  IMPORTED_SOURCE_IDS_QUERY,
  SNAPSHOT_TIMES_CHUNK,
  bucketActiveImports,
  diffNewDatasets,
  discoverOpenNeuroDatasets,
  keepByModality,
  parseDatasetsPage,
} from "../src/services/openneuro-discovery";
import { computePublishMetrics } from "../src/services/publish-metrics";
import { freshDb, realD1 } from "./helpers/d1";

describe("keepByModality", () => {
  test("in-scope modalities (incl. mixed) pass", () => {
    expect(keepByModality(["eeg"])).toBe(true);
    expect(keepByModality(["meg"])).toBe(true);
    expect(keepByModality(["ieeg"])).toBe(true);
    expect(keepByModality(["emg"])).toBe(true);
    expect(keepByModality(["nirs"])).toBe(true); // fNIRS
    expect(keepByModality(["motion"])).toBe(true); // MoBI
    expect(keepByModality(["eeg", "motion"])).toBe(true); // MoBI eeg+motion
    expect(keepByModality(["eeg", "mri"])).toBe(true); // mixed
    expect(keepByModality(["MOTION"])).toBe(true); // case-insensitive
    expect(keepByModality(["EEG"])).toBe(true); // case-insensitive
  });

  test("out-of-scope / empty / garbage rejected", () => {
    expect(keepByModality(["mri"])).toBe(false);
    expect(keepByModality(["pet"])).toBe(false);
    expect(keepByModality(["bold", "anat"])).toBe(false);
    expect(keepByModality([])).toBe(false);
    // @ts-expect-error defensive against non-array
    expect(keepByModality(null)).toBe(false);
    // @ts-expect-error defensive against non-string items
    expect(keepByModality([1, {}])).toBe(false);
  });
});

describe("parseDatasetsPage", () => {
  test("extracts datasets + cursor from a real response shape", () => {
    const json = {
      data: {
        datasets: {
          pageInfo: { hasNextPage: true, endCursor: "CURSOR1" },
          edges: [
            {
              node: {
                id: "ds000001",
                latestSnapshot: {
                  tag: "1.0.0",
                  created: "2020-05-14T14:56:55.000Z",
                  summary: { modalities: ["EEG"] },
                },
              },
            },
            {
              node: {
                id: "ds000002",
                latestSnapshot: { tag: "00002", summary: { modalities: ["mri"] } },
              },
            },
          ],
        },
      },
    };
    const page = parseDatasetsPage(json);
    expect(page.hasNextPage).toBe(true);
    expect(page.endCursor).toBe("CURSOR1");
    expect(page.datasets).toEqual([
      {
        id: "ds000001",
        latestTag: "1.0.0",
        latestCreated: "2020-05-14T14:56:55.000Z",
        modalities: ["eeg"], // lowercased
      },
      // No `created` in the node: null, never a made-up time.
      { id: "ds000002", latestTag: "00002", latestCreated: null, modalities: ["mri"] },
    ]);
  });

  test("tolerates missing latestSnapshot / summary / modalities without throwing", () => {
    const json = {
      data: {
        datasets: {
          pageInfo: {},
          edges: [
            { node: { id: "ds1" } }, // no snapshot
            { node: { id: "ds2", latestSnapshot: { tag: "1.0.0" } } }, // no summary
            { node: { id: "ds3", latestSnapshot: { summary: {} } } }, // no modalities/tag
            { node: { id: 123 } }, // bad id -> skipped
            "not-an-edge",
          ],
        },
      },
    };
    const page = parseDatasetsPage(json);
    expect(page.hasNextPage).toBe(false);
    expect(page.endCursor).toBeNull();
    expect(page.unsettledIds).toEqual(["ds1", "ds2", "ds3"]);
    expect(page.datasets).toEqual([
      { id: "ds1", latestTag: null, latestCreated: null, modalities: [] },
      { id: "ds2", latestTag: "1.0.0", latestCreated: null, modalities: [] },
      { id: "ds3", latestTag: null, latestCreated: null, modalities: [] },
    ]);
  });

  test("non-object / error payload -> empty terminal page", () => {
    expect(parseDatasetsPage(null)).toEqual({
      datasets: [],
      nodeIds: [],
      unsettledIds: [],
      hasNextPage: false,
      endCursor: null,
      count: null,
      edgeCount: 0,
      unresolvedEdges: 0,
    });
    expect(parseDatasetsPage({ errors: [{ message: "boom" }] })).toEqual({
      datasets: [],
      nodeIds: [],
      unsettledIds: [],
      hasNextPage: false,
      endCursor: null,
      count: null,
      edgeCount: 0,
      unresolvedEdges: 0,
    });
  });
});

describe("diffNewDatasets", () => {
  const ds = (id: string): DiscoveredDataset => ({ id, latestTag: "1.0.0", modalities: ["eeg"] });

  test("returns discovered minus imported/inFlight/terminal, order preserved", () => {
    const discovered = [ds("ds1"), ds("ds2"), ds("ds3"), ds("ds4"), ds("ds5")];
    const result = diffNewDatasets(
      discovered,
      new Set(["ds2"]), // imported
      new Set(["ds3"]), // in-flight
      new Set(["ds4"]), // terminal
    );
    expect(result.map((d) => d.id)).toEqual(["ds1", "ds5"]);
  });

  test("empty exclusions -> all new; everything excluded -> empty", () => {
    const discovered = [ds("ds1"), ds("ds2")];
    expect(diffNewDatasets(discovered, new Set(), new Set(), new Set()).map((d) => d.id)).toEqual([
      "ds1",
      "ds2",
    ]);
    expect(diffNewDatasets(discovered, new Set(["ds1", "ds2"]), new Set(), new Set())).toHaveLength(
      0,
    );
  });
});

describe("bucketActiveImports", () => {
  test("buckets in-flight vs terminal; excludes complete/failed", () => {
    const { inFlight, terminal } = bucketActiveImports([
      { source_id: "ds1", status: "preparing" },
      { source_id: "ds2", status: "copying" },
      { source_id: "ds3", status: "finalizing" },
      { source_id: "ds4", status: "quarantined" },
      { source_id: "ds5", status: "rolled_back" },
      { source_id: "ds6", status: "complete" }, // covered by datasets.source_id
      { source_id: "ds7", status: "failed" }, // transient; Phase 2 decides retry
    ]);
    expect([...inFlight].sort()).toEqual(["ds1", "ds2", "ds3"]);
    expect([...terminal].sort()).toEqual(["ds4", "ds5"]);
  });
});

describe("dedup queries (real bun:sqlite)", () => {
  let db: Database;

  beforeEach(() => {
    db = freshDb();
  });

  test("IMPORTED_SOURCE_IDS_QUERY returns only real managed openneuro source_ids (excludes catalog shadows)", () => {
    db.run(
      `INSERT INTO datasets (dataset_id, source, source_id, owner_user_id, name) VALUES
        ('on000132','openneuro','ds000132',15, 'Dataset'),  -- real managed import
        ('on007964','openneuro','ds007964',15, 'Dataset'),  -- real managed import
        ('ds000246','openneuro','ds000246',-1, 'Dataset'),  -- folded CATALOG SHADOW: must be excluded (#646)
        ('ds001785','openneuro','ds001785',-1, 'Dataset'),  -- folded CATALOG SHADOW: must be excluded
        ('nm000200','nemar.org',NULL,15, 'Dataset'),        -- not openneuro
        ('on999','openneuro',NULL,15, 'Dataset');           -- openneuro but no source_id`,
    );
    const ids = (db.query(IMPORTED_SOURCE_IDS_QUERY).all() as { source_id: string }[]).map(
      (r) => r.source_id,
    );
    // ds000246 / ds001785 (owner=-1 catalog shadows) are NOT counted as imported,
    // so discovery will pick them up as candidates -- the 2026-06-20 stall fix.
    expect(ids.sort()).toEqual(["ds000132", "ds007964"]);
  });

  test("ACTIVE_IMPORTS_QUERY + bucketActiveImports over real import_jobs rows", () => {
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, status) VALUES
        ('on1','openneuro','ds1','copying'),
        ('on2','openneuro','ds2','quarantined'),
        ('on3','openneuro','ds3','complete'),
        ('on4','openneuro','ds4','finalizing');`,
    );
    const rows = db.query(ACTIVE_IMPORTS_QUERY).all() as { source_id: string; status: string }[];
    const { inFlight, terminal } = bucketActiveImports(rows);
    expect([...inFlight].sort()).toEqual(["ds1", "ds4"]);
    expect([...terminal]).toEqual(["ds2"]);
  });
});

describe("discoverOpenNeuroDatasets pagination (injected fetch, real Responses)", () => {
  // Build a real GraphQL-page Response from dataset specs. No mock library:
  // a plain function returning genuine Response objects, testing the real loop.
  const node = (id: string, modalities: string[]) => ({
    node: { id, latestSnapshot: { tag: "1.0.0", summary: { modalities } } },
  });
  const pageResponse = (
    edges: ReturnType<typeof node>[],
    hasNextPage: boolean,
    endCursor: string | null,
  ) =>
    new Response(
      JSON.stringify({ data: { datasets: { pageInfo: { hasNextPage, endCursor }, edges } } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  test("follows the cursor across pages and filters by modality", async () => {
    const pages = [
      pageResponse([node("ds1", ["eeg"]), node("ds2", ["mri"])], true, "C1"),
      pageResponse([node("ds3", ["meg"]), node("ds4", ["eeg", "mri"])], false, null),
    ];
    let i = 0;
    const got = await discoverOpenNeuroDatasets({ fetchImpl: async () => pages[i++] });
    expect(i).toBe(2); // both pages fetched
    expect(got.map((d) => d.id)).toEqual(["ds1", "ds3", "ds4"]); // ds2 (mri-only) dropped
  });

  test("a mid-scan GraphQL error with NO usable data THROWS instead of ending the scan silently", async () => {
    const pages = [
      pageResponse([node("ds1", ["eeg"])], true, "C1"),
      new Response(JSON.stringify({ data: null, errors: [{ message: "rate limited" }] }), {
        status: 200,
      }),
    ];
    let i = 0;
    await expect(discoverOpenNeuroDatasets({ fetchImpl: async () => pages[i++] })).rejects.toThrow(
      /no usable data.datasets on page 1: rate limited/,
    );
  });

  test("a PARTIAL errors array (valid data.datasets + per-dataset field error) does NOT throw", async () => {
    // OpenNeuro returns HTTP 200 with valid `data.datasets` AND an `errors` array
    // when one dataset's latestSnapshot 404s (path [...,"latestSnapshot"]). The scan
    // must proceed -- skipping only the broken dataset -- not abort the whole import.
    // This is the real-world bug that left auto-import dead despite real candidates.
    const pages = [
      new Response(
        JSON.stringify({
          data: {
            datasets: {
              pageInfo: { hasNextPage: true, endCursor: "C1" },
              // ds1 valid; ds2's snapshot resolution failed -> field nulled.
              edges: [node("ds1", ["eeg"]), { node: { id: "ds2", latestSnapshot: null } }],
            },
          },
          errors: [
            { message: "Not Found", path: ["datasets", "edges", 1, "node", "latestSnapshot"] },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
      pageResponse([node("ds3", ["meg"])], false, null),
    ];
    let i = 0;
    const got = await discoverOpenNeuroDatasets({ fetchImpl: async () => pages[i++] });
    expect(i).toBe(2); // pagination continued past the partial-error page
    // ds1 + ds3 kept; ds2 (null snapshot -> no modalities) skipped, not fatal.
    expect(got.map((d) => d.id)).toEqual(["ds1", "ds3"]);
  });

  test("hitting the maxPages cap with more pages THROWS (never silently truncates)", async () => {
    // Every page claims another page -> the cap, not the API, stops the scan.
    const fetchImpl = async () => pageResponse([node("dsX", ["eeg"])], true, "NEXT");
    await expect(discoverOpenNeuroDatasets({ fetchImpl, maxPages: 2 })).rejects.toThrow(
      /maxPages cap \(2\)/,
    );
  });

  test("a non-2xx HTTP response THROWS", async () => {
    const fetchImpl = async () => new Response("upstream down", { status: 503 });
    await expect(discoverOpenNeuroDatasets({ fetchImpl })).rejects.toThrow(/HTTP 503 on page 0/);
  });

  test("a 200 with data.datasets=null (no errors array) THROWS, not a silent empty scan", async () => {
    // GraphQL partial success: the connection field is null but there is no
    // `errors` array. parseDatasetsPage would read it as an empty terminal page;
    // discover must throw so dedup never mistakes it for "nothing new" (#784).
    const fetchImpl = async () =>
      new Response(JSON.stringify({ data: { datasets: null } }), { status: 200 });
    await expect(discoverOpenNeuroDatasets({ fetchImpl })).rejects.toThrow(
      /no usable data\.datasets on page 0/,
    );
  });

  // A page WITH OpenNeuro's pageInfo.count (the total). The completeness guard
  // cross-checks scanned edges against this total.
  const pageWithCount = (
    edges: ReturnType<typeof node>[],
    count: number,
    hasNextPage: boolean,
    endCursor: string | null,
  ) =>
    new Response(
      JSON.stringify({
        data: { datasets: { pageInfo: { count, hasNextPage, endCursor }, edges } },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  test("THROWS if pagination ends far below pageInfo.count (silent-truncation guard)", async () => {
    // OpenNeuro reports 1000 total but the connection claims no next page after 3
    // edges -> a truncated scan. Must fail loud, not import a 3-of-1000 slice.
    const fetchImpl = async () =>
      pageWithCount(
        [node("ds1", ["eeg"]), node("ds2", ["meg"]), node("ds3", ["nirs"])],
        1000,
        false,
        null,
      );
    await expect(discoverOpenNeuroDatasets({ fetchImpl })).rejects.toThrow(
      /truncated: scanned 3 of ~1000/,
    );
  });

  test("full coverage (scanned ~= pageInfo.count) does NOT throw", async () => {
    // 2 pages, 4 datasets, count=4 -> complete; the guard passes.
    const pages = [
      pageWithCount([node("ds1", ["eeg"]), node("ds2", ["meg"])], 4, true, "C1"),
      pageWithCount([node("ds3", ["ieeg"]), node("ds4", ["motion"])], 4, false, null),
    ];
    let i = 0;
    const got = await discoverOpenNeuroDatasets({ fetchImpl: async () => pages[i++] });
    expect(got.map((d) => d.id)).toEqual(["ds1", "ds2", "ds3", "ds4"]); // incl. motion
  });
});

// ---------------------------------------------------------------------------
// Snapshot times (epic #2713, #2717; migration 0183)
// ---------------------------------------------------------------------------

const RECORDED_PAGE = JSON.parse(
  readFileSync(
    join(import.meta.dir, "fixtures/openneuro-graphql/graphql-datasets-page.response.json"),
    "utf-8",
  ),
) as {
  data: {
    datasets: {
      pageInfo: Record<string, unknown>;
      edges: { node: { id: string; latestSnapshot: { tag: string; created: string } } }[];
    };
  };
};

describe("the recorded discovery page carries created", () => {
  test("every node of OpenNeuro's real answer parses with its tag and created", () => {
    const page = parseDatasetsPage(RECORDED_PAGE);
    expect(page.datasets).toHaveLength(RECORDED_PAGE.data.datasets.edges.length);
    for (const d of page.datasets) {
      expect(d.latestTag).not.toBeNull();
      expect(d.latestCreated).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    // One value checked against the recording by eye: ds000248 1.2.4, an in-scope MEG dataset.
    expect(page.datasets.find((d) => d.id === "ds000248")).toEqual({
      id: "ds000248",
      latestTag: "1.2.4",
      latestCreated: "2020-12-11T09:14:57.000Z",
      modalities: expect.arrayContaining(["meg"]),
    });
  });
});

describe("discovery records snapshot times", () => {
  type Row = {
    source_id: string;
    tag: string;
    created_at: string | null;
    first_seen_at: string | null;
  };
  const rows = (db: Database) =>
    db
      .query(
        "SELECT source_id, tag, created_at, first_seen_at FROM openneuro_snapshot_times ORDER BY source_id, tag",
      )
      .all() as Row[];

  /**
   * The recorded page's nodes, served as ONE complete page. The recording is page 1 of 20, so its
   * own pageInfo (count 1969, hasNextPage) would make the scan refuse as truncated; the pageInfo
   * here is built for the test, the nodes are OpenNeuro's.
   */
  const recordedAsOnePage = () => {
    const edges = RECORDED_PAGE.data.datasets.edges;
    return new Response(
      JSON.stringify({
        data: {
          datasets: {
            pageInfo: { count: edges.length, hasNextPage: false, endCursor: null },
            edges,
          },
        },
      }),
      { status: 200 },
    );
  };

  test("a complete scan writes one row per in-scope dataset, with created and first_seen_at", async () => {
    const db = freshDb();
    const now = new Date("2026-12-03T17:00:00.000Z");
    const found = await discoverOpenNeuroDatasets({
      fetchImpl: async () => recordedAsOnePage(),
      db: realD1(db),
      now,
    });
    expect(found.length).toBeGreaterThan(0);
    const written = rows(db);
    // In scope only: the recording also holds MRI datasets, and none of them is written.
    expect(written.map((r) => r.source_id)).toEqual(found.map((d) => d.id).sort());
    expect(written.find((r) => r.source_id === "ds000248")).toEqual({
      source_id: "ds000248",
      tag: "1.2.4",
      created_at: "2020-12-11T09:14:57.000Z",
      first_seen_at: "2026-12-03T17:00:00.000Z",
    });
    expect(written.some((r) => r.source_id === "ds000001")).toBe(false); // mri
  });

  test("a complete write records the scan; a write that fails records no scan", async () => {
    const db = freshDb();
    const scans = () =>
      db.query("SELECT scanned_at, in_scope FROM openneuro_discovery_scans").all();
    const found = await discoverOpenNeuroDatasets({
      fetchImpl: async () => recordedAsOnePage(),
      db: realD1(db),
      now: new Date("2026-12-03T17:00:00.000Z"),
    });
    expect(scans()).toEqual([{ scanned_at: "2026-12-03T17:00:00.000Z", in_scope: found.length }]);

    // A real refusal from the database: the snapshot rows cannot be written, so the scan is not
    // recorded either, and the scan's own answer still comes back.
    db.run(`CREATE TRIGGER refuse_times BEFORE INSERT ON openneuro_snapshot_times
            BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    db.run("DELETE FROM openneuro_snapshot_times");
    const again = await discoverOpenNeuroDatasets({
      fetchImpl: async () => recordedAsOnePage(),
      db: realD1(db),
      now: new Date("2026-12-03T17:30:00.000Z"),
    });
    expect(again).toHaveLength(found.length);
    expect(scans()).toHaveLength(1);
  });

  test("an inexact scan records one diagnostic and prunes only expired diagnostics", async () => {
    const db = freshDb();
    db.run(`INSERT INTO audit_log (action, resource_id, timestamp) VALUES
      ('openneuro_discovery_inexact', 'expired', datetime('now', '-31 days')),
      ('openneuro_discovery_inexact', 'recent', datetime('now', '-29 days')),
      ('another_action', 'expired', datetime('now', '-31 days'))`);
    const diagnostics = () =>
      db
        .query("SELECT resource_id, details FROM audit_log WHERE action = ? ORDER BY id")
        .all("openneuro_discovery_inexact") as { resource_id: string; details: string | null }[];
    await discoverOpenNeuroDatasets({ db: realD1(db), fetchImpl: async () => recordedAsOnePage() });
    expect(diagnostics().map((row) => row.resource_id)).toEqual(["expired", "recent"]);
    expect(db.query("SELECT * FROM openneuro_discovery_scans").all()).toHaveLength(1);

    const page = (edges: unknown[], endCursor: string | null, paths: unknown[][]) =>
      Response.json({
        data: { datasets: { edges, pageInfo: { count: 25, hasNextPage: !!endCursor, endCursor } } },
        errors: paths.map((path) => ({ path, message: "Not Found" })),
      });
    const noSnapshots = Array.from({ length: 21 }, (_, index) => ({
      node: { id: `ds${String(24 - index).padStart(6, "0")}`, latestSnapshot: null },
    }));
    const snapshot = { tag: "1.0.0", created: null, summary: { modalities: ["mri"] } };
    const pages = [
      page([null, { node: { id: "ds000002", latestSnapshot: snapshot } }, ...noSnapshots], "next", [
        ["datasets", "edges", 0, "node", "latestSnapshot"],
        ["datasets", "edges", 1, "node", "latestSnapshot", "created"],
      ]),
      page([{ node: { id: "ds000001", latestSnapshot: snapshot } }], null, [
        ["datasets", "edges", 0, "node", "latestSnapshot", "created"],
      ]),
    ];
    let index = 0;
    await discoverOpenNeuroDatasets({ db: realD1(db), fetchImpl: async () => pages[index++] });

    const [recent, diagnostic] = diagnostics();
    expect(diagnostics()).toHaveLength(2);
    expect(recent.resource_id).toBe("recent");
    expect(diagnostic.resource_id).toBe("auto-import");
    expect(JSON.parse(diagnostic.details as string)).toEqual({
      expected_total: 25,
      scanned_total: 24,
      error_pages: 2,
      error_count: 3,
      unresolved_errors: 2,
      unsettled_ids: [
        "ds000001",
        "ds000002",
        ...noSnapshots
          .map((edge) => edge.node.id)
          .reverse()
          .slice(0, 18),
      ],
    });
    expect(
      db.query("SELECT resource_id FROM audit_log WHERE action = 'another_action'").all(),
    ).toEqual([{ resource_id: "expired" }]);
    expect(db.query("SELECT * FROM openneuro_discovery_scans").all()).toHaveLength(1);
  });

  test("an audit write failure still returns the completed inexact scan", async () => {
    const db = freshDb();
    db.run(`CREATE TRIGGER refuse_diagnostic BEFORE INSERT ON audit_log
      WHEN NEW.action = 'openneuro_discovery_inexact'
      BEGIN SELECT RAISE(ABORT, 'test diagnostic write refusal'); END`);
    const datasets = RECORDED_PAGE.data.datasets;
    const found = await discoverOpenNeuroDatasets({
      db: realD1(db),
      fetchImpl: async () => Response.json({ data: { datasets: { ...datasets, pageInfo: {} } } }),
    });
    expect(found.length).toBeGreaterThan(0);
    expect(rows(db)).toHaveLength(found.length);
    expect(db.query("SELECT * FROM openneuro_discovery_scans").all()).toHaveLength(0);
  });

  test("only an exact scan records a scan row; an inexact one leaves the clock at created", async () => {
    const db = freshDb();
    const DAY = 86_400_000;
    const T0 = Math.floor(Date.now() / 1000) * 1000;
    const at = (ago: number) => new Date(T0 - ago);
    const node = (id: string, created: string) => ({
      node: { id, latestSnapshot: { tag: "1.0.0", created, summary: { modalities: ["eeg"] } } },
    });
    const page = (edges: unknown[], count: number, errors?: unknown[]) => async () =>
      new Response(
        JSON.stringify({
          ...(errors ? { errors } : {}),
          data: { datasets: { pageInfo: { count, hasNextPage: false, endCursor: null }, edges } },
        }),
      );
    const others = Array.from({ length: 19 }, (_, i) =>
      node(`ds9000${String(i).padStart(2, "0")}`, at(30 * DAY).toISOString()),
    );
    const scans = () =>
      (
        db.query("SELECT scanned_at FROM openneuro_discovery_scans ORDER BY scanned_at").all() as {
          scanned_at: string;
        }[]
      ).map((r) => r.scanned_at);

    // Ten days ago, an exact scan: the start of the measurement.
    await discoverOpenNeuroDatasets({
      fetchImpl: page(others, 19),
      db: realD1(db),
      now: at(10 * DAY),
    });
    // Six days ago, a scan that saw 19 of 20 (95 percent, inside the truncation guard) and did not
    // return ds000301, created seven days ago: its snapshot rows are written, no scan row.
    await discoverOpenNeuroDatasets({
      fetchImpl: page(others, 20),
      db: realD1(db),
      now: at(6 * DAY),
    });
    // Five and a half days ago, an exact count but a page with a per-dataset field error: no scan row.
    await discoverOpenNeuroDatasets({
      fetchImpl: page(others, 19, [{ message: "Not Found", path: ["datasets", "edges", 0] }]),
      db: realD1(db),
      now: at(5.5 * DAY),
    });
    // Five days ago, an exact scan that returns it.
    const withIt = [...others, node("ds000301", at(7 * DAY).toISOString())];
    await discoverOpenNeuroDatasets({
      fetchImpl: page(withIt, 20),
      db: realD1(db),
      now: at(5 * DAY),
    });
    expect(scans()).toEqual([at(10 * DAY).toISOString(), at(5 * DAY).toISOString()]);
    expect(db.query("SELECT COUNT(*) AS n FROM openneuro_snapshot_times").get()).toEqual({ n: 20 });

    // Published an hour after the scan that saw it. No recorded scan lies between its creation and
    // that scan, so its clock starts at created: 49 hours, not one.
    db.run(
      "INSERT INTO datasets (dataset_id, name, owner_user_id, source, source_id, visibility) VALUES ('on000301', 'x', 1, 'openneuro', 'ds000301', 'public')",
    );
    db.run(
      "INSERT INTO dataset_versions (dataset_id, version, doi, source_version, source_version_basis) VALUES ('on000301', '1.0.0', 'd', '1.0.0', 'doi')",
    );
    db.prepare(
      "INSERT INTO publication_requests (dataset_id, status, requested_by, approved_at) VALUES ('on000301', 'published', 1, ?)",
    ).run(
      at(5 * DAY - 3_600_000)
        .toISOString()
        .slice(0, 19)
        .replace("T", " "),
    );
    const m = await computePublishMetrics(realD1(db));
    expect(m.first_imports.median_hours).toBe(49);
  });

  test("a later scan keeps first_seen_at and fills a created that was missing", async () => {
    const db = freshDb();
    const page = (created: string | null, tag = "1.0.0") =>
      new Response(
        JSON.stringify({
          data: {
            datasets: {
              pageInfo: { count: 1, hasNextPage: false, endCursor: null },
              edges: [
                {
                  node: {
                    id: "ds1",
                    latestSnapshot: { tag, created, summary: { modalities: ["eeg"] } },
                  },
                },
              ],
            },
          },
        }),
      );
    // This first answer has no `created`: a shape OpenNeuro did not send on 2026-12-03, built here
    // to prove a missing value is stored as unknown and filled later, never invented.
    await discoverOpenNeuroDatasets({
      fetchImpl: async () => page(null),
      db: realD1(db),
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(rows(db)).toEqual([
      {
        source_id: "ds1",
        tag: "1.0.0",
        created_at: null,
        first_seen_at: "2026-12-01T00:00:00.000Z",
      },
    ]);
    await discoverOpenNeuroDatasets({
      fetchImpl: async () => page("2026-11-30T12:00:00.000Z"),
      db: realD1(db),
      now: new Date("2026-12-02T00:00:00.000Z"),
    });
    expect(rows(db)).toEqual([
      {
        source_id: "ds1",
        tag: "1.0.0",
        created_at: "2026-11-30T12:00:00.000Z",
        first_seen_at: "2026-12-01T00:00:00.000Z",
      },
    ]);
    // A new tag is a new row with its own first_seen_at; the old row is kept.
    await discoverOpenNeuroDatasets({
      fetchImpl: async () => page("2026-12-02T10:00:00.000Z", "1.0.1"),
      db: realD1(db),
      now: new Date("2026-12-03T00:00:00.000Z"),
    });
    expect(rows(db).map((r) => [r.tag, r.first_seen_at])).toEqual([
      ["1.0.0", "2026-12-01T00:00:00.000Z"],
      ["1.0.1", "2026-12-03T00:00:00.000Z"],
    ]);
  });

  test("more rows than one statement carries are all written", async () => {
    const db = freshDb();
    const n = SNAPSHOT_TIMES_CHUNK * 2 + 7;
    const edges = Array.from({ length: n }, (_, i) => ({
      node: {
        id: `ds${String(i).padStart(6, "0")}`,
        latestSnapshot: {
          tag: "1.0.0",
          created: "2026-01-01T00:00:00.000Z",
          summary: { modalities: ["eeg"] },
        },
      },
    }));
    await discoverOpenNeuroDatasets({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: {
              datasets: { pageInfo: { count: n, hasNextPage: false, endCursor: null }, edges },
            },
          }),
        ),
      db: realD1(db),
    });
    expect(rows(db)).toHaveLength(n);
  });

  test("a truncated scan records nothing, and a scan with no db writes nothing either", async () => {
    const db = freshDb();
    const truncated = new Response(
      JSON.stringify({
        data: {
          datasets: {
            pageInfo: { count: 1969, hasNextPage: false, endCursor: null },
            edges: RECORDED_PAGE.data.datasets.edges,
          },
        },
      }),
    );
    await expect(
      discoverOpenNeuroDatasets({ fetchImpl: async () => truncated, db: realD1(db) }),
    ).rejects.toThrow(/truncated/);
    await discoverOpenNeuroDatasets({ fetchImpl: async () => recordedAsOnePage() });
    expect(rows(db)).toEqual([]);
    expect(
      db.query("SELECT * FROM audit_log WHERE action = 'openneuro_discovery_inexact'").all(),
    ).toEqual([]);
  });
});
