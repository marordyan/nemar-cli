/**
 * Catalog metadata-write tests (#646 / #648, contracted in #652).
 *
 * Exercises the real functions against a real in-memory SQLite engine via a
 * thin D1 adapter that FORWARDS every call to bun:sqlite (no canned responses,
 * no faked behavior — the SQL and data are real). This tests the actual
 * COALESCE-preserve UPDATE on the `datasets` source of truth, the readme 8 KB
 * truncation, and the embed-text builder, rather than pinning source strings.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeDatasetCatalogFields } from "../backend/src/services/dataset-metadata-columns";
import {
  buildDatasetEmbedText,
  reembedDatasetVector,
} from "../backend/src/services/dataset-search";
import { buildDatasetSummaryText } from "../backend/src/services/dataset-summary-text";
import { freshDb } from "../backend/test/helpers/d1";

// Real-engine D1 shim: each method runs against the underlying bun:sqlite DB.
// Not a mock — there are no canned return values; every result comes from
// SQLite executing the real statement.
function realD1(db: Database): D1Database {
  return {
    prepare(sql: string) {
      const stmt = db.query(sql);
      let bound: unknown[] = [];
      const api = {
        bind(...p: unknown[]) {
          bound = p;
          return api;
        },
        run() {
          const r = stmt.run(...(bound as never[]));
          return Promise.resolve({ success: true, meta: { changes: r.changes } });
        },
        first<T>() {
          return Promise.resolve((stmt.get(...(bound as never[])) as T) ?? null);
        },
        all<T>() {
          return Promise.resolve({ results: stmt.all(...(bound as never[])) as T[] });
        },
      };
      return api;
    },
  } as unknown as D1Database;
}

function seededDb(): Database {
  const db = freshDb();
  db.exec(
    `INSERT INTO datasets (dataset_id, name, description, authors, license, license_tier, readme, bids_version, sessions_count, updated_at, owner_user_id)
     VALUES ('nm000200', 'Old Name', 'old desc', 'Existing Author', 'CC0', 'public', 'old readme', '1.0.0', 2, '2020-01-01', 1)`,
  );
  return db;
}

describe("writeDatasetCatalogFields", () => {
  test("COALESCE-preserves existing values when a field is null", async () => {
    const db = seededDb();
    // Bun 1.4.3 includes trigger writes in the change count. Disable search maintenance
    // on this fresh database so the count measures the catalog update alone.
    db.exec("DROP TRIGGER datasets_fts_au");
    db.exec("DROP TRIGGER datasets_embed_dirty_au");
    const res = await writeDatasetCatalogFields(realD1(db), "nm000200", {
      authors: "New Author", // updated
      license: null, // preserve
      name: null, // preserve (NOT NULL column must not be clobbered)
      description: null, // preserve
      readme: null, // preserve
      bids_version: "1.8.0", // updated
    });
    expect(res.changes).toBe(1);
    const row = db
      .query(
        "SELECT name, description, authors, license, license_tier, readme, bids_version FROM datasets WHERE dataset_id='nm000200'",
      )
      .get() as Record<string, unknown>;
    expect(row.authors).toBe("New Author");
    expect(row.bids_version).toBe("1.8.0");
    expect(row.license).toBe("CC0"); // preserved
    expect(row.license_tier).toBe("public"); // preserved (null license -> COALESCE keeps tier)
    expect(row.name).toBe("Old Name"); // preserved
    expect(row.description).toBe("old desc"); // preserved
    expect(row.readme).toBe("old readme"); // preserved
  });

  test("truncates a long readme to 8 KB", async () => {
    const db = seededDb();
    await writeDatasetCatalogFields(realD1(db), "nm000200", { readme: "x".repeat(10_000) });
    const row = db
      .query("SELECT LENGTH(readme) AS len FROM datasets WHERE dataset_id='nm000200'")
      .get() as { len: number };
    expect(row.len).toBe(8192);
  });

  test("writes every field through (guards against bind-order transposition)", async () => {
    const db = seededDb();
    await writeDatasetCatalogFields(realD1(db), "nm000200", {
      name: "Fresh Title",
      description: "fresh desc",
      authors: "Fresh Author",
      license: "MIT",
      readme: "fresh readme",
      bids_version: "1.9.0",
      sessions_count: 7,
    });
    const row = db
      .query(
        "SELECT name, description, authors, license, license_tier, readme, bids_version, sessions_count FROM datasets WHERE dataset_id='nm000200'",
      )
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      name: "Fresh Title",
      description: "fresh desc",
      authors: "Fresh Author",
      license: "MIT",
      license_tier: "unknown", // derived from "MIT" (#653)
      readme: "fresh readme",
      bids_version: "1.9.0",
      sessions_count: 7,
    });
  });

  test("reports changes=0 for an unknown dataset (no silent write)", async () => {
    const db = seededDb();
    const res = await writeDatasetCatalogFields(realD1(db), "does-not-exist", { authors: "X" });
    expect(res.changes).toBe(0);
  });
});

describe("buildDatasetEmbedText", () => {
  // The text itself is specified in test/dataset-summary-text.test.ts; this pins
  // that the embedding builder IS that builder, so the vector and the reranker
  // can never read different texts for one dataset.
  test("is the shared summary-text builder", () => {
    expect(buildDatasetEmbedText).toBe(buildDatasetSummaryText);
  });

  test("joins the abstract, keywords, modalities and tasks, one per line", () => {
    expect(
      buildDatasetEmbedText({
        name: "Motor Imagery EEG",
        description:
          "Left and right hand motor imagery in 20 participants, recorded with a cap. ".repeat(4),
        keywords_json: JSON.stringify([{ term: "motor imagery" }, { term: "BCI" }]),
        modalities: "eeg",
        tasks: "rest",
      }),
    ).toMatch(
      /^Motor Imagery EEG\nLeft and right hand.*\nKeywords: motor imagery, BCI\nModalities: eeg\nTasks: rest$/s,
    );
  });

  test("omits empty/null parts", () => {
    expect(buildDatasetEmbedText({ name: "Only Name", modalities: null, tasks: "" })).toBe(
      "Only Name",
    );
  });
});

describe("reembedDatasetVector guard", () => {
  test("returns false without throwing (and without touching the DB) when AI/Vectorize are unset", async () => {
    // The guard returns before any DB/AI/Vectorize use, so passing undefined
    // bindings + a never-touched db is a real early-return, not a mock.
    await expect(
      reembedDatasetVector({} as unknown as D1Database, undefined, undefined, "nm000200"),
    ).resolves.toBe(false);
  });
});

describe("hook wiring (anti-regression pins)", () => {
  const enrichSrc = readFileSync(
    join(import.meta.dir, "..", "backend/src/services/enrich-dataset.ts"),
    "utf8",
  );
  const reindexSrc = readFileSync(
    join(import.meta.dir, "..", "backend/src/services/dataset-reindex.ts"),
    "utf8",
  );

  for (const [name, src] of [
    ["enrich-dataset", enrichSrc],
    ["dataset-reindex", reindexSrc],
  ] as const) {
    test(`${name} writes the datasets source of truth + re-embeds, and no longer touches nemar_catalog`, () => {
      // #646 contract (#652): the hooks write `datasets` and re-embed only.
      // The nemar_catalog mirror is gone -- fail loudly if it ever returns.
      expect(src).toContain("writeDatasetCatalogFields(");
      expect(src).toContain("reembedDatasetVector(");
      expect(src).not.toContain("syncNemarCatalogFromEnrichment(");
      expect(src).not.toContain("nemar_catalog");
    });
  }

  test("both hooks guard an empty README with `|| null` (can't clobber stored readme)", () => {
    expect(enrichSrc).toContain("readmeContent || null");
    expect(reindexSrc).toContain("readme || null");
  });
});
