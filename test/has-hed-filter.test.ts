/**
 * End-to-end test for the GET /datasets `?has_hed=1` filter clause (#869 phase 4).
 *
 * Real bun:sqlite + the ACTUAL migration 0056. Proves `AND d.has_hed = 1` selects
 * ONLY classified-HED rows, excluding both 0 (checked, no HED) and NULL (not
 * classified yet) -- the property that makes the website's "Has HED" filter
 * correct after this epic (no more false positives like on007058). No mocks.
 *
 * Scope note: this covers the SQL clause builder + execution. The query-string
 * parse (`has_hed=1` OR `has_hed=true` -> hasHed) lives at the HTTP handler layer
 * and is intentionally NOT exercised here (no Miniflare/HTTP-layer unit test in
 * this repo; the project avoids mocking the Worker runtime).
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { buildDatasetFilterClauses } from "../backend/src/routes/datasets/catalog";
import { freshDb } from "../backend/test/helpers/d1";

function seededDb(): Database {
  const db = freshDb();
  const ins = db.query(
    "INSERT INTO datasets (dataset_id, name, has_hed, concept_doi, owner_user_id) VALUES (?,?,?,?,1)",
  );
  ins.run("nm000001", "has hed + doi", 1, "doi:10.x/nm000001");
  ins.run("nm000002", "has hed, no doi", 1, null);
  ins.run("nm000003", "checked, no hed", 0, "doi:10.x/nm000003");
  ins.run("nm000004", "not classified", null, null);
  return db;
}

const select = (db: Database, clause: string, params: (string | number)[]) =>
  (
    db
      .query(`SELECT d.dataset_id FROM datasets d WHERE 1=1${clause}`)
      .all(...(params as never[])) as Array<{ dataset_id: string }>
  )
    .map((r) => r.dataset_id)
    .sort();

describe("?has_hed=1 filter end-to-end", () => {
  test("selects only has_hed=1 rows (excludes 0 and NULL)", () => {
    const db = seededDb();
    const params: (string | number)[] = [];
    const clause = buildDatasetFilterClauses(params, { hasHed: true });
    expect(clause).toContain("d.has_hed = 1");
    expect(select(db, clause, params)).toEqual(["nm000001", "nm000002"]);
    db.close();
  });

  test("no has_hed filter returns every row (including 0 and NULL)", () => {
    const db = seededDb();
    const params: (string | number)[] = [];
    const clause = buildDatasetFilterClauses(params, {});
    expect(select(db, clause, params)).toEqual(["nm000001", "nm000002", "nm000003", "nm000004"]);
    db.close();
  });

  test("hasHed stacks with hasDoi (both literal clauses apply in real SQL)", () => {
    const db = seededDb();
    const params: (string | number)[] = [];
    const clause = buildDatasetFilterClauses(params, { hasHed: true, hasDoi: true });
    // nm000002 has HED but no DOI; nm000003 has a DOI but no HED -> both excluded.
    expect(select(db, clause, params)).toEqual(["nm000001"]);
    db.close();
  });
});
