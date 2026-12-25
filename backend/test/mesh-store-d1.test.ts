/**
 * The MeSH mirror's generation store on Miniflare D1 (the implementation `wrangler --local`
 * runs) with every migration applied. Every descriptor, term and index row is written by the
 * production path: the committed desc2026 excerpt goes through `parseMeshDescriptors` and
 * `writeMeshDescriptorBatch`, never a hand-written INSERT.
 *
 * The excerpt holds 14 descriptors and 88 entry terms, no two of a descriptor's terms equal once
 * normalized, so the counts below are the fixture's.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { MESH_ACTIVATION_FLOORS } from "../src/services/mesh/constants";
import {
  type MeshDescriptorRecord,
  parseMeshDescriptors,
} from "../src/services/mesh/descriptor-xml";
import {
  type MeshSource,
  abandonMeshGeneration,
  activateMeshGeneration,
  beginMeshGeneration,
  meshMirrorFreshness,
  purgeMeshGenerationRows,
  readMeshMirrorState,
  writeMeshDescriptorBatch,
  writeMeshSyncState,
} from "../src/services/mesh/store";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne } from "./helpers/miniflare-lifecycle";

const FIXTURE = new Uint8Array(
  readFileSync(join(import.meta.dir, "fixtures/mesh/desc2026-excerpt.xml")),
);
const DESCRIPTORS = 14;
const TERMS = 88;
const TEST_FLOORS = { minDescriptors: 1, minTerms: 1, minShareOfActive: 0.9 };
const NOW = new Date("2026-12-03T12:00:00Z");

const SOURCE_2026: MeshSource = {
  meshYear: 2026,
  url: "https://nlmpubs.nlm.nih.gov/projects/mesh/MESH_FILES/xmlmesh/desc2026.gz",
  lastModified: "Wed, 12 Aug 2026 18:33:47 GMT",
  etag: '"1008a44-658ddd3fe86cb"',
};

let counter = 0;
const DB_COUNT = 24;

/**
 * One instance with DB_COUNT databases, each test taking the next one. A test abandoned at its
 * timeout takes workerd with it; the helper replaces the instance before the next test, whose database
 * has a fresh copy of the schema.
 */
const d1Databases = Object.fromEntries(
  Array.from({ length: DB_COUNT }, (_, i) => [`DB${i + 1}`, `mesh-store-${i + 1}`]),
);
const kept = keepMiniflareForFile({
  start: () =>
    startMiniflareWithD1Template(
      Object.values(d1Databases),
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases,
        }),
    ),
  probe: async ({ mf }) => selectOne(await mf.getD1Database(`DB${DB_COUNT}`)),
});

async function freshD1(): Promise<D1Database> {
  counter += 1;
  if (counter > DB_COUNT) throw new Error("raise DB_COUNT");
  const d1 = (await kept.current.mf.getD1Database(`DB${counter}`)) as unknown as D1Database;
  return d1;
}

/**
 * Each test applies every migration to its own fresh database, which can pass Bun's 5 s test
 * default under load. A test that still times out takes Miniflare's workerd with it; the helper above
 * replaces the instance before the next test, so only that test fails.
 */
const D1_TEST_TIMEOUT_MS = 60_000;

function fixtureStream(): ReadableStream<Uint8Array> {
  return new Blob([FIXTURE]).stream();
}

/** The fixture's records in batches of `size`, each with the cursor after it. */
async function fixtureBatches(
  size: number,
): Promise<{ records: MeshDescriptorRecord[]; cursorAfter: number }[]> {
  const batches: { records: MeshDescriptorRecord[]; cursorAfter: number }[] = [];
  let current: MeshDescriptorRecord[] = [];
  let seen = 0;
  for await (const r of parseMeshDescriptors(fixtureStream())) {
    current.push(r);
    seen += 1;
    if (current.length === size) {
      batches.push({ records: current, cursorAfter: seen });
      current = [];
    }
  }
  if (current.length > 0) batches.push({ records: current, cursorAfter: seen });
  return batches;
}

async function begin(db: D1Database, source: MeshSource = SOURCE_2026): Promise<number> {
  const r = await beginMeshGeneration(db, source, NOW);
  if (!("generation" in r)) throw new Error(`expected a new generation, got ${JSON.stringify(r)}`);
  return r.generation;
}

async function load(db: D1Database, generation: number, size = 4): Promise<void> {
  for (const b of await fixtureBatches(size)) {
    await writeMeshDescriptorBatch(db, generation, b.records, b.cursorAfter, NOW);
  }
}

async function count(db: D1Database, sql: string, ...params: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...params)
    .first<{ n: number }>();
  return row?.n ?? -1;
}

async function rowCounts(db: D1Database, generation: number) {
  return {
    descriptors: await count(
      db,
      "SELECT COUNT(*) AS n FROM mesh_descriptors WHERE generation = ?",
      generation,
    ),
    terms: await count(db, "SELECT COUNT(*) AS n FROM mesh_terms WHERE generation = ?", generation),
    fts: await count(
      db,
      "SELECT COUNT(*) AS n FROM mesh_label_fts WHERE rowid IN (SELECT id FROM mesh_descriptors WHERE generation = ?)",
      generation,
    ),
  };
}

async function releaseRow(db: D1Database, generation: number) {
  return db
    .prepare("SELECT * FROM mesh_releases WHERE generation = ?")
    .bind(generation)
    .first<{ state: string; cursor: number; ended_at: string | null; purged_at: string | null }>();
}

/** Load the fixture as a new generation and serve it, under the test floors. */
async function activeGeneration(db: D1Database, source: MeshSource = SOURCE_2026): Promise<number> {
  const g = await begin(db, source);
  await load(db, g);
  const r = await activateMeshGeneration(db, g, NOW, TEST_FLOORS);
  expect(r.activated).toBe(true);
  return g;
}

describe("loading a generation", () => {
  test(
    "writes every descriptor, term and label index row, and advances the cursor",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      await load(db, g, 5);
      expect(await rowCounts(db, g)).toEqual({
        descriptors: DESCRIPTORS,
        terms: TERMS,
        fts: DESCRIPTORS,
      });
      expect(await count(db, "SELECT COUNT(*) AS n FROM mesh_label_fts")).toBe(DESCRIPTORS);
      expect((await releaseRow(db, g))?.cursor).toBe(DESCRIPTORS);
      const state = await readMeshMirrorState(db);
      expect(state.loading?.generation).toBe(g);
      expect(state.active).toBeNull();
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a repeated batch and two interleaved writers leave one copy of every row",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      const batches = await fixtureBatches(3);
      await writeMeshDescriptorBatch(db, g, batches[0].records, batches[0].cursorAfter, NOW);
      await writeMeshDescriptorBatch(db, g, batches[0].records, batches[0].cursorAfter, NOW);
      // Two writers race over the same batches, in opposite orders.
      await Promise.all([
        (async () => {
          for (const b of batches)
            await writeMeshDescriptorBatch(db, g, b.records, b.cursorAfter, NOW);
        })(),
        (async () => {
          for (const b of [...batches].reverse()) {
            await writeMeshDescriptorBatch(db, g, b.records, b.cursorAfter, NOW);
          }
        })(),
      ]);
      await load(db, g, 4);
      expect(await rowCounts(db, g)).toEqual({
        descriptors: DESCRIPTORS,
        terms: TERMS,
        fts: DESCRIPTORS,
      });
      expect(await count(db, "SELECT COUNT(*) AS n FROM mesh_label_fts")).toBe(DESCRIPTORS);
      expect(await count(db, "SELECT COUNT(DISTINCT rowid) AS n FROM mesh_label_fts")).toBe(
        DESCRIPTORS,
      );
      expect((await releaseRow(db, g))?.cursor).toBe(DESCRIPTORS);
      // A late retry of the first batch does not move the cursor backwards.
      await writeMeshDescriptorBatch(db, g, batches[0].records, batches[0].cursorAfter, NOW);
      expect((await releaseRow(db, g))?.cursor).toBe(DESCRIPTORS);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "the trigram label index finds a substring of a normalized label",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      await load(db, g);
      const ids = await db
        .prepare(`SELECT rowid AS id FROM mesh_label_fts WHERE mesh_label_fts MATCH '"encephalog"'`)
        .all<{ id: number }>();
      const uis = await db
        .prepare("SELECT id, ui FROM mesh_descriptors WHERE generation = ?")
        .bind(g)
        .all<{ id: number; ui: string }>();
      const uiById = new Map(uis.results.map((r) => [r.id, r.ui]));
      expect(ids.results.map((r) => uiById.get(r.id)).sort()).toEqual(["D004569", "D015225"]);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a batch over 500 records is refused",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      const [one] = (await fixtureBatches(1))[0].records;
      const many = Array.from({ length: 501 }, (_, i) => ({
        ...one,
        ui: `D9${String(i).padStart(6, "0")}`,
      }));
      await expect(writeMeshDescriptorBatch(db, g, many, 501, NOW)).rejects.toThrow("at most 500");
      expect(await rowCounts(db, g)).toEqual({ descriptors: 0, terms: 0, fts: 0 });
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a batch holding a record whose label is not among its terms is refused whole",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      const [first] = await fixtureBatches(5);
      // D004569 as parsed, less its preferred term: what a record that lost its concept list,
      // or its label's term, reaches the store as.
      const records = first.records.map((r) =>
        r.ui === "D004569" ? { ...r, terms: r.terms.filter((t) => t !== r.label) } : r,
      );
      expect(records.find((r) => r.ui === "D004569")?.terms.length).toBe(3);
      await expect(
        writeMeshDescriptorBatch(db, g, records, first.cursorAfter, NOW),
      ).rejects.toThrow("D004569");
      expect(await rowCounts(db, g)).toEqual({ descriptors: 0, terms: 0, fts: 0 });
      expect((await releaseRow(db, g))?.cursor).toBe(0);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a second begin while one is loading answers alreadyLoading",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      expect(await beginMeshGeneration(db, { ...SOURCE_2026, meshYear: 2027 }, NOW)).toEqual({
        alreadyLoading: g,
      });
      expect(await count(db, "SELECT COUNT(*) AS n FROM mesh_releases")).toBe(1);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a batch written after the release was abandoned writes no row in any table",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      const batches = await fixtureBatches(5);
      await writeMeshDescriptorBatch(db, g, batches[0].records, batches[0].cursorAfter, NOW);
      const before = await rowCounts(db, g);
      expect(before.descriptors).toBe(5);
      expect(await abandonMeshGeneration(db, g, "etag changed mid-load", NOW)).toEqual({
        abandoned: true,
      });
      const late = await writeMeshDescriptorBatch(
        db,
        g,
        batches[1].records,
        batches[1].cursorAfter,
        NOW,
      );
      expect(late).toEqual({ written: false, descriptorsInserted: 0, termsInserted: 0 });
      expect(await rowCounts(db, g)).toEqual(before);
      expect(await count(db, "SELECT COUNT(*) AS n FROM mesh_label_fts")).toBe(5);
      const row = await releaseRow(db, g);
      expect(row?.state).toBe("abandoned");
      expect(row?.cursor).toBe(5);
    },
    D1_TEST_TIMEOUT_MS,
  );
});

describe("activating a generation", () => {
  test(
    "the production floors refuse the 14-record excerpt and leave it loading; test floors serve it",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      await load(db, g);
      expect(await activateMeshGeneration(db, g, NOW)).toEqual({
        activated: false,
        reason: "below_min_descriptors",
        descriptorCount: DESCRIPTORS,
        termCount: TERMS,
      });
      expect(
        await activateMeshGeneration(db, g, NOW, { ...MESH_ACTIVATION_FLOORS, minDescriptors: 1 }),
      ).toMatchObject({ activated: false, reason: "below_min_terms" });
      expect((await releaseRow(db, g))?.state).toBe("loading");
      expect((await readMeshMirrorState(db)).active).toBeNull();

      expect(await activateMeshGeneration(db, g, NOW, TEST_FLOORS)).toEqual({
        activated: true,
        alreadyActive: false,
        descriptorCount: DESCRIPTORS,
        termCount: TERMS,
      });
      const state = await readMeshMirrorState(db);
      expect(state.active?.generation).toBe(g);
      expect(state.active?.descriptorCount).toBe(DESCRIPTORS);
      expect(state.active?.termCount).toBe(TERMS);
      expect(state.active?.activatedAt).toBe(NOW.toISOString());
      expect(state.loading).toBeNull();
      // Activating it again changes nothing.
      expect(await activateMeshGeneration(db, g, NOW, TEST_FLOORS)).toMatchObject({
        activated: true,
        alreadyActive: true,
      });
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "the share-of-active floor alone refuses a load much smaller than the active release",
    async () => {
      const db = await freshD1();
      const first = await activeGeneration(db);
      // The active release recorded 100 descriptors; the new load holds 14, under 90% of that.
      await db
        .prepare("UPDATE mesh_releases SET descriptor_count = 100 WHERE generation = ?")
        .bind(first)
        .run();
      const second = await begin(db);
      await load(db, second);
      expect(await activateMeshGeneration(db, second, NOW, TEST_FLOORS)).toMatchObject({
        activated: false,
        reason: "below_share_of_active",
      });
      const state = await readMeshMirrorState(db);
      expect(state.active?.generation).toBe(first);
      expect(state.loading?.generation).toBe(second);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "an abandoned release cannot be activated and the active release stays active",
    async () => {
      const db = await freshD1();
      const first = await activeGeneration(db);
      const second = await begin(db);
      await load(db, second);
      await abandonMeshGeneration(db, second, "refused", NOW);
      expect(await activateMeshGeneration(db, second, NOW, TEST_FLOORS)).toEqual({
        activated: false,
        reason: "not_loading",
      });
      const state = await readMeshMirrorState(db);
      expect(state.active?.generation).toBe(first);
      expect(state.unpurged.map((r) => [r.generation, r.state, r.lastError])).toEqual([
        [second, "abandoned", "refused"],
      ]);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a second generation activated retires the first",
    async () => {
      const db = await freshD1();
      const first = await activeGeneration(db);
      const later = new Date("2027-01-15T05:20:00Z");
      const second = await begin(db, { ...SOURCE_2026, meshYear: 2027 });
      await load(db, second);
      expect(await activateMeshGeneration(db, second, later, TEST_FLOORS)).toMatchObject({
        activated: true,
      });
      expect(
        await count(db, "SELECT COUNT(*) AS n FROM mesh_releases WHERE state = 'active'"),
      ).toBe(1);
      const old = await releaseRow(db, first);
      expect(old?.state).toBe("retired");
      expect(old?.ended_at).toBe(later.toISOString());
      const state = await readMeshMirrorState(db);
      expect(state.active?.generation).toBe(second);
      expect(state.unpurged.map((r) => r.generation)).toEqual([first]);
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "an activation that loses a race with an abandon leaves the first release served",
    async () => {
      const db = await freshD1();
      const first = await activeGeneration(db);
      const second = await begin(db);
      await load(db, second);
      // The activation reads the release as loading before its transaction; the abandon can land
      // in between, and then the transaction must neither retire the first release nor serve the
      // second. Whichever wins, exactly one release is active.
      const [activation, abandon] = await Promise.all([
        activateMeshGeneration(db, second, NOW, TEST_FLOORS),
        abandonMeshGeneration(db, second, "etag changed mid-load", NOW),
      ]);
      expect(
        await count(db, "SELECT COUNT(*) AS n FROM mesh_releases WHERE state = 'active'"),
      ).toBe(1);
      const state = await readMeshMirrorState(db);
      if (activation.activated) {
        expect(abandon).toEqual({ abandoned: false });
        expect(state.active?.generation).toBe(second);
        expect((await releaseRow(db, first))?.state).toBe("retired");
      } else {
        expect(activation).toEqual({ activated: false, reason: "not_loading" });
        expect(abandon).toEqual({ abandoned: true });
        expect(state.active?.generation).toBe(first);
        expect((await releaseRow(db, second))?.state).toBe("abandoned");
      }
    },
    D1_TEST_TIMEOUT_MS,
  );
});

describe("purging a retired generation", () => {
  test(
    "maxRows 5 takes several calls, removes only that generation's rows, then stamps purged_at",
    async () => {
      const db = await freshD1();
      const first = await activeGeneration(db);
      const second = await activeGeneration(db);
      const firstIds = (
        await db
          .prepare("SELECT id FROM mesh_descriptors WHERE generation = ?")
          .bind(first)
          .all<{ id: number }>()
      ).results.map((r) => r.id);
      expect(firstIds.length).toBe(DESCRIPTORS);

      expect(await purgeMeshGenerationRows(db, second, 5, NOW)).toEqual({ refused: "active" });
      expect(await rowCounts(db, second)).toEqual({
        descriptors: DESCRIPTORS,
        terms: TERMS,
        fts: DESCRIPTORS,
      });

      let calls = 0;
      let deleted = 0;
      for (;;) {
        calls += 1;
        if (calls > 50) throw new Error("purge never finished");
        const r = await purgeMeshGenerationRows(db, first, 5, NOW);
        if (!("deleted" in r)) throw new Error(`refused: ${r.refused}`);
        deleted += r.deleted;
        if (r.done) break;
        expect((await releaseRow(db, first))?.purged_at).toBeNull();
      }
      // 88 terms at 5 per call need 18 calls.
      expect(calls).toBe(Math.ceil(TERMS / 5));
      expect(deleted).toBe(DESCRIPTORS + TERMS);
      expect(await rowCounts(db, first)).toEqual({ descriptors: 0, terms: 0, fts: 0 });
      expect(
        await count(
          db,
          "SELECT COUNT(*) AS n FROM mesh_label_fts WHERE rowid IN (SELECT value FROM json_each(?))",
          JSON.stringify(firstIds),
        ),
      ).toBe(0);
      expect(await rowCounts(db, second)).toEqual({
        descriptors: DESCRIPTORS,
        terms: TERMS,
        fts: DESCRIPTORS,
      });
      expect(await count(db, "SELECT COUNT(*) AS n FROM mesh_label_fts")).toBe(DESCRIPTORS);
      expect((await releaseRow(db, first))?.purged_at).toBe(NOW.toISOString());
      expect((await readMeshMirrorState(db)).unpurged).toEqual([]);
      expect(await purgeMeshGenerationRows(db, first, 5, NOW)).toEqual({ deleted: 0, done: true });
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a loading generation is refused",
    async () => {
      const db = await freshD1();
      const g = await begin(db);
      await load(db, g);
      expect(await purgeMeshGenerationRows(db, g, 5, NOW)).toEqual({ refused: "loading" });
      expect(await rowCounts(db, g)).toEqual({
        descriptors: DESCRIPTORS,
        terms: TERMS,
        fts: DESCRIPTORS,
      });
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a generation loaded after a purge never reuses a purged descriptor id",
    async () => {
      const db = await freshD1();
      await activeGeneration(db);
      // The abandoned generation holds the highest ids; once purged, a plain rowid table would hand
      // them out again, and a stale index row could then shadow a new descriptor.
      const abandoned = await begin(db);
      await load(db, abandoned);
      const maxAbandoned = await count(
        db,
        "SELECT MAX(id) AS n FROM mesh_descriptors WHERE generation = ?",
        abandoned,
      );
      await abandonMeshGeneration(db, abandoned, "test", NOW);
      expect(await purgeMeshGenerationRows(db, abandoned, 100, NOW)).toEqual({
        deleted: DESCRIPTORS + TERMS,
        done: true,
      });
      const third = await begin(db);
      await load(db, third);
      expect(
        await count(db, "SELECT MIN(id) AS n FROM mesh_descriptors WHERE generation = ?", third),
      ).toBeGreaterThan(maxAbandoned);
    },
    D1_TEST_TIMEOUT_MS,
  );
});

describe("reading the mirror's state after a restore", () => {
  test(
    "an active release without descriptor rows reads as orphanedActive, and the next activation retires it",
    async () => {
      const db = await freshD1();
      const first = await activeGeneration(db);
      // A restored database carries the release row but none of the derived rows.
      await db.prepare("DELETE FROM mesh_descriptors WHERE generation = ?").bind(first).run();
      const state = await readMeshMirrorState(db);
      expect(state.active).toBeNull();
      expect(state.orphanedActive?.generation).toBe(first);
      expect(meshMirrorFreshness(state, NOW).status).toBe("empty");

      const second = await begin(db);
      await load(db, second);
      expect(await activateMeshGeneration(db, second, NOW, TEST_FLOORS)).toMatchObject({
        activated: true,
      });
      const after = await readMeshMirrorState(db);
      expect(after.active?.generation).toBe(second);
      expect(after.orphanedActive).toBeNull();
      expect((await releaseRow(db, first))?.state).toBe("retired");
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a missing sync-state row reads as all-null and the next write recreates it",
    async () => {
      const db = await freshD1();
      await db.prepare("DELETE FROM mesh_sync_state").run();
      expect((await readMeshMirrorState(db)).sync).toEqual({
        lastCheckAt: null,
        lastCheckOkAt: null,
        lastCheckError: null,
        newestSeen: null,
        refused: null,
        updatedAt: null,
      });
      await writeMeshSyncState(
        db,
        { lastCheckAt: NOW.toISOString(), lastCheckOkAt: NOW.toISOString() },
        NOW,
      );
      await writeMeshSyncState(
        db,
        {
          refused: {
            year: 2026,
            lastModified: null,
            etag: '"x"',
            reason: "below_min_terms",
            at: NOW.toISOString(),
          },
        },
        NOW,
      );
      expect(await count(db, "SELECT COUNT(*) AS n FROM mesh_sync_state")).toBe(1);
      const sync = (await readMeshMirrorState(db)).sync;
      expect(sync.lastCheckAt).toBe(NOW.toISOString());
      expect(sync.lastCheckOkAt).toBe(NOW.toISOString());
      expect(sync.refused).toEqual({
        year: 2026,
        lastModified: null,
        etag: '"x"',
        reason: "below_min_terms",
        at: NOW.toISOString(),
      });
      expect(sync.updatedAt).toBe(NOW.toISOString());
    },
    D1_TEST_TIMEOUT_MS,
  );
});

describe("meshMirrorFreshness", () => {
  test(
    "empty, current, behind_year and newer_release_unloaded",
    async () => {
      const db = await freshD1();
      expect(meshMirrorFreshness(await readMeshMirrorState(db), NOW)).toEqual({
        status: "empty",
        reasons: [],
      });

      await activeGeneration(db);
      expect(meshMirrorFreshness(await readMeshMirrorState(db), NOW)).toEqual({
        status: "current",
        reasons: [],
      });

      // The last check saw the file that is loaded.
      const seenAt = NOW.toISOString();
      await writeMeshSyncState(
        db,
        {
          newestSeen: {
            year: 2026,
            lastModified: SOURCE_2026.lastModified,
            etag: SOURCE_2026.etag,
            at: seenAt,
          },
        },
        NOW,
      );
      expect(meshMirrorFreshness(await readMeshMirrorState(db), NOW)).toEqual({
        status: "current",
        reasons: [],
      });

      expect(
        meshMirrorFreshness(await readMeshMirrorState(db), new Date("2027-01-02T00:00:00Z")),
      ).toEqual({
        status: "stale",
        reasons: ["behind_year"],
      });

      await writeMeshSyncState(
        db,
        {
          newestSeen: {
            year: 2026,
            lastModified: SOURCE_2026.lastModified,
            etag: '"1008a44-ffffffffffff"',
            at: seenAt,
          },
        },
        NOW,
      );
      expect(meshMirrorFreshness(await readMeshMirrorState(db), NOW)).toEqual({
        status: "stale",
        reasons: ["newer_release_unloaded"],
      });
    },
    D1_TEST_TIMEOUT_MS,
  );

  test(
    "a validator missing on one side, or a weak ETag, still names the served file",
    async () => {
      const db = await freshD1();
      await activeGeneration(db);
      const seen = async (lastModified: string | null, etag: string | null, year = 2026) => {
        await writeMeshSyncState(
          db,
          { newestSeen: { year, lastModified, etag, at: NOW.toISOString() } },
          NOW,
        );
        return meshMirrorFreshness(await readMeshMirrorState(db), NOW);
      };
      const current = { status: "current", reasons: [] };
      const stale = { status: "stale", reasons: ["newer_release_unloaded"] };
      expect(await seen(SOURCE_2026.lastModified, null)).toEqual(current);
      expect(await seen(null, SOURCE_2026.etag)).toEqual(current);
      expect(await seen(SOURCE_2026.lastModified, `W/${SOURCE_2026.etag}`)).toEqual(current);
      expect(await seen("Thu, 01 Jan 2027 00:00:00 GMT", null)).toEqual(stale);
      expect(await seen("Thu, 01 Jan 2027 00:00:00 GMT", SOURCE_2026.etag)).toEqual(stale);
      expect(await seen(null, null, 2027)).toEqual(stale);
    },
    D1_TEST_TIMEOUT_MS,
  );
});
