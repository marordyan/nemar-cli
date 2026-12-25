/**
 * An empty modality result says what the vocabulary is (#1744).
 *
 * The modality filter is a whole-token match (#1711), so `ee` or `mot` returns
 * nothing, which is correct and indistinguishable from an empty catalog. The
 * MCP `search_datasets` tool answers a zero-result modality filter with the same
 * sentence the CLI prints (`MODALITY_VOCABULARY_NOTE`), and the parameter
 * description carries the example values, generated from the one declared list.
 *
 * Driven through the registered tool against a real bun:sqlite database with
 * every migration applied; the schema checks read the registration mirror the
 * server advertises, not the wire contract.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  MODALITY_FILTER_DESCRIPTION,
  MODALITY_FILTER_EXAMPLES,
  MODALITY_VOCABULARY_NOTE,
} from "../../shared/modality-filter";
import { searchDatasetsInputSchema4 } from "../src/mcp/schemas";
import { searchDatasetsTool } from "../src/mcp/tools/search-datasets";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

function insertDataset(db: Database, datasetId: string, modalities: string): void {
  db.query(
    `INSERT INTO datasets (dataset_id, owner_user_id, name, visibility, status, is_sandbox, modalities)
     VALUES (?, -1, ?, 'public', 'active', 0, ?)`,
  ).run(datasetId, `Fixture ${datasetId}`, modalities);
}

describe("MCP search_datasets: a zero-result modality filter names the vocabulary", () => {
  let db: Database;
  let toolEnv: Pick<Bindings, "DB" | "AI" | "VECTORIZE">;

  beforeEach(() => {
    db = freshDb();
    insertDataset(db, "nm500001", "eeg");
    insertDataset(db, "nm500002", "eeg,motion");
    // The Workers AI and Vectorize bindings are the transport boundary: a fixed
    // embedding and an index with no matches, so the semantic tier runs to
    // completion (the same shape search-vector-filter.test.ts uses).
    toolEnv = {
      DB: realD1(db),
      AI: { run: async () => ({ data: [[0.1, 0.2]] }) } as unknown as Ai,
      VECTORIZE: { query: async () => ({ matches: [] }) } as unknown as VectorizeIndex,
    };
  });

  async function run(args: Parameters<typeof searchDatasetsTool>[1]) {
    const outcome = await searchDatasetsTool(toolEnv, args);
    expect(outcome.result.isError).toBeUndefined();
    const text = (outcome.result.content as { text: string }[])[0].text;
    return JSON.parse(text) as { count: number; note?: string };
  }

  test("browsing with a partial modality returns nothing and carries the note", async () => {
    const body = await run({ modality: "ee", limit: 20 });
    expect(body.count).toBe(0);
    expect(body.note).toBe(MODALITY_VOCABULARY_NOTE);
  });

  test("a query narrowed by a partial modality carries the note too", async () => {
    const body = await run({ query: "Fixture", modality: "mot", limit: 20 });
    expect(body.count).toBe(0);
    expect(body.note).toContain(MODALITY_VOCABULARY_NOTE);
  });

  test("a modality that matches carries no note", async () => {
    const body = await run({ modality: "motion", limit: 20 });
    expect(body.count).toBe(1);
    expect(body.note).toBeUndefined();
  });

  test("a zero result without a modality filter carries no note", async () => {
    const body = await run({ task: "no-such-task", limit: 20 });
    expect(body.count).toBe(0);
    expect(body.note).toBeUndefined();
  });
});

describe("the modality vocabulary is generated from one declared list", () => {
  test("the advertised parameter description names every declared example", () => {
    const advertised = searchDatasetsInputSchema4.shape.modality.description ?? "";
    expect(advertised).toBe(MODALITY_FILTER_DESCRIPTION);
    for (const value of MODALITY_FILTER_EXAMPLES) {
      expect(advertised).toContain(value);
      expect(MODALITY_VOCABULARY_NOTE).toContain(value);
    }
  });

  test("neither text points at an endpoint an MCP agent or the CLI cannot call", () => {
    expect(MODALITY_FILTER_DESCRIPTION).not.toContain("/datasets/facets");
    expect(MODALITY_VOCABULARY_NOTE).not.toContain("/datasets/facets");
  });

  test("the examples are lowercase whole tokens with no repeats", () => {
    expect(new Set(MODALITY_FILTER_EXAMPLES).size).toBe(MODALITY_FILTER_EXAMPLES.length);
    for (const value of MODALITY_FILTER_EXAMPLES) expect(value).toMatch(/^[a-z]+$/);
  });
});
