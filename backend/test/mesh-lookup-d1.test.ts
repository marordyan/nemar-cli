/**
 * Lookups against the MeSH mirror on Miniflare D1 (the implementation `wrangler --local` runs)
 * with every migration applied. The served release is the committed desc2026 excerpt, loaded and
 * activated by the production store functions; no row is inserted by hand.
 *
 * CI TIER: unit-pure. Offline: no network at all.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { lookupMeshInMirror, searchMeshDescriptors } from "../src/services/mesh/lookup";
import { type MeshMirrorState, readMeshMirrorState } from "../src/services/mesh/store";
import { loadMeshFixture } from "./helpers/mesh-mirror";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne } from "./helpers/miniflare-lifecycle";

const NOW = new Date("2026-12-03T12:00:00Z");
const DB_COUNT = 4;

let counter = 0;
let db: D1Database;
let generation: number;
let state: MeshMirrorState;
let synthetic: D1Database;
let syntheticGeneration: number;
let syntheticState: MeshMirrorState;

/**
 * Records written after the excerpt, through the same batch writer, for cases desc2026 does not
 * hold: it has no entry term naming two descriptors, its labels are ASCII, and no two of its
 * labels of equal length sort differently by label than by UI.
 */
const SYNTHETIC = [
  // A second owner of the entry term "EEG", whose label also holds "EEG" as a whole word.
  { ui: "D999999", label: "EEG Synthetic Montage", terms: ["EEG Synthetic Montage", "EEG"] },
  // The trigram index folds a final sigma into a medial one; instr does not.
  { ui: "D999998", label: "Σσσ Synthetic", terms: ["Σσσ Synthetic"] },
  // Equal length; label order (Beta, Zeta) disagrees with UI order (D000002, D999997).
  { ui: "D000002", label: "Zeta Synthetic Probe", terms: ["Zeta Synthetic Probe"] },
  { ui: "D999997", label: "Beta Synthetic Probe", terms: ["Beta Synthetic Probe"] },
];

/** A fresh database on `mf`, with every migration applied. */
async function freshD1(mf: Miniflare): Promise<D1Database> {
  counter += 1;
  if (counter > DB_COUNT) throw new Error("raise DB_COUNT");
  const d1 = (await mf.getD1Database(`DB${counter}`)) as unknown as D1Database;
  return d1;
}

/**
 * The served mirror and the synthetic one, each in its own database with every migration applied, and
 * the state each reads. The start runs again on a replacement; each test reads these from `current` in
 * its `beforeEach`.
 */
const d1Databases = Object.fromEntries(
  Array.from({ length: DB_COUNT }, (_, i) => [`DB${i + 1}`, `mesh-lookup-${i + 1}`]),
);
const kept = keepMiniflareForFile({
  start: async () => {
    counter = 0;
    return startMiniflareWithD1Template(
      Object.values(d1Databases),
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases,
        }),
      async (mf) => {
        const served = await freshD1(mf);
        const servedGeneration = await loadMeshFixture(served, NOW);
        const servedState = await readMeshMirrorState(served);
        const synth = await freshD1(mf);
        const synthGeneration = await loadMeshFixture(synth, NOW, SYNTHETIC);
        const synthState = await readMeshMirrorState(synth);
        return {
          db: served,
          generation: servedGeneration,
          state: servedState,
          synthetic: synth,
          syntheticGeneration: synthGeneration,
          syntheticState: synthState,
        };
      },
    );
  },
  probe: ({ db }) => selectOne(db),
});

beforeEach(() => {
  ({ db, generation, state, synthetic, syntheticGeneration, syntheticState } = kept.current);
});

const lookup = (term: string) => lookupMeshInMirror(db, term, state);

describe("lookupMeshInMirror", () => {
  test("a preferred label matches on the label rung", async () => {
    expect(await lookup("electroencephalography")).toEqual({
      status: "found",
      ui: "D004569",
      label: "Electroencephalography",
      matched: "label",
    });
  });

  test("an entry term, in any case and spacing, corrects to its descriptor", async () => {
    for (const term of ["EEG", "eeg", " EEG "]) {
      expect(await lookup(term)).toEqual({
        status: "found",
        ui: "D004569",
        label: "Electroencephalography",
        matched: "entry",
      });
    }
  });

  test("a non-ASCII entry term matches, normalized the same way on both sides", async () => {
    expect(await lookup("Åland Islands")).toEqual({
      status: "found",
      ui: "D005387",
      label: "Finland",
      matched: "entry",
    });
  });

  test("a term inside a label, punctuation included, matches on the contains rung", async () => {
    // "potentials, visual" is neither a label nor an entry term of the excerpt.
    expect(await lookup("potentials, visual")).toEqual({
      status: "found",
      ui: "D005074",
      label: "Evoked Potentials, Visual",
      matched: "contains",
    });
  });

  test("a whole word of a label matches on the contains rung, at punctuation too", async () => {
    expect(await lookup("visual")).toEqual({
      status: "found",
      ui: "D005074",
      label: "Evoked Potentials, Visual",
      matched: "contains",
    });
    // A hyphen bounds a word: "Event-Related Potentials, P300".
    expect(await lookup("related")).toMatchObject({ status: "found", ui: "D018913" });
  });

  test("a fragment of a word never corrects to the label holding it", async () => {
    // "encephalog" is inside electroencephalography and magnetoencephalography, "eep" inside sleep.
    expect(await lookup("encephalog")).toEqual({ status: "not_found" });
    expect(await lookup("eep")).toEqual({ status: "not_found" });
  });

  test("of two equally long labels holding the term, the lower normalized label wins", async () => {
    // "Beta Synthetic Probe" sorts first by label, "Zeta Synthetic Probe" (D000002) by UI.
    expect(await lookupMeshInMirror(synthetic, "synthetic probe", syntheticState)).toEqual({
      status: "found",
      ui: "D999997",
      label: "Beta Synthetic Probe",
      matched: "contains",
    });
  });

  test("a term under three characters never reaches the contains rung", async () => {
    // "ep" is inside "Sleep" and "Evoked Potentials, Visual", but a two-character term is too short.
    expect(await lookup("ep")).toEqual({ status: "not_found" });
  });

  test("FTS query syntax in a term is matched as text, never parsed", async () => {
    for (const term of ['elec"tro', "NEAR(sleep memory)", "sleep*"]) {
      expect(await lookup(term)).toEqual({ status: "not_found" });
    }
  });

  test("a term in no label and no entry term is not found", async () => {
    expect(await lookup("BrainWaveStuff123NotReal")).toEqual({ status: "not_found" });
  });

  test("an empty mirror is unavailable, not a miss", async () => {
    const empty = await freshD1(kept.current.mf);
    const emptyState = await readMeshMirrorState(empty);
    expect(await lookupMeshInMirror(empty, "EEG", emptyState)).toEqual({
      status: "unavailable",
      reason: "mirror_empty",
    });
  });

  test("a database error is unavailable with its message", async () => {
    const broken = await freshD1(kept.current.mf);
    await loadMeshFixture(broken, NOW);
    const brokenState = await readMeshMirrorState(broken);
    await broken.prepare("DROP TABLE mesh_terms").run();
    const got = await lookupMeshInMirror(broken, "EEG", brokenState);
    expect(got.status).toBe("unavailable");
    expect(got.status === "unavailable" && got.reason).toStartWith("mirror_error: ");
    expect(got.status === "unavailable" && got.reason).toContain("mesh_terms");
  });

  test("an entry term shared by two descriptors ends the ladder as ambiguous", async () => {
    // desc2026 has no entry term that names two descriptors, so the second owner of "EEG" is
    // synthetic. Its label holds "EEG" as a whole word, so the contains rung would have matched.
    expect(await lookupMeshInMirror(synthetic, "EEG", syntheticState)).toEqual({
      status: "ambiguous",
      candidates: 2,
    });
    // Its own label still matches.
    expect(
      (await lookupMeshInMirror(synthetic, "eeg synthetic montage", syntheticState)).status,
    ).toBe("found");
  });
});

describe("searchMeshDescriptors", () => {
  const uis = async (term: string, match: "exact" | "contains" | "startswith", limit = 10) => {
    const got = await searchMeshDescriptors(db, generation, term, match, limit);
    if (got.status !== "ok") throw new Error(`refused: ${JSON.stringify(got)}`);
    return got.descriptors.map((d) => d.ui);
  };

  test("exact matches a preferred label only, never an entry term", async () => {
    expect(
      await searchMeshDescriptors(db, generation, "Electroencephalography", "exact", 10),
    ).toEqual({ status: "ok", descriptors: [{ ui: "D004569", label: "Electroencephalography" }] });
    expect(await uis("EEG", "exact")).toEqual([]);
  });

  test("contains lists labels shortest first, then by normalized label, and honors limit", async () => {
    expect(await uis("encephalog", "contains")).toEqual(["D004569", "D015225"]);
    expect(await uis("encephalog", "contains", 1)).toEqual(["D004569"]);
    // Shorter label first: "electromyography" (16) before "electroencephalography" (22).
    expect(await uis("electro", "contains")).toEqual(["D004576", "D004569"]);
  });

  test("contains breaks a length tie by normalized label, not by UI", async () => {
    const got = await searchMeshDescriptors(
      synthetic,
      syntheticGeneration,
      "synthetic probe",
      "contains",
      10,
    );
    expect(got).toEqual({
      status: "ok",
      descriptors: [
        { ui: "D999997", label: "Beta Synthetic Probe" },
        { ui: "D000002", label: "Zeta Synthetic Probe" },
      ],
    });
  });

  test("contains lists only labels that hold the term as written", async () => {
    // desc2026 labels are ASCII, so the sigma record is synthetic. The trigram index folds the
    // final sigma of "ςςς" into the "σσσ" of its label; instr does not.
    const search = (term: string) =>
      searchMeshDescriptors(synthetic, syntheticGeneration, term, "contains", 10);
    expect(await search("ςςς")).toEqual({ status: "ok", descriptors: [] });
    expect(await search("σσσ")).toEqual({
      status: "ok",
      descriptors: [{ ui: "D999998", label: "Σσσ Synthetic" }],
    });
  });

  test("startswith lists labels by prefix in the same order", async () => {
    expect(await uis("evoked", "startswith")).toEqual(["D005074"]);
    expect(await uis("ele", "startswith")).toEqual(["D004576", "D004569"]);
    expect(await uis("ele", "startswith", 1)).toEqual(["D004576"]);
    // A label that merely contains the prefix is not listed.
    expect(await uis("encephalog", "startswith")).toEqual([]);
  });

  test("contains and startswith refuse a term under three characters", async () => {
    for (const match of ["contains", "startswith"] as const) {
      expect(await searchMeshDescriptors(db, generation, "ep", match, 10)).toEqual({
        status: "refused",
        reason: "term_too_short",
        minLength: 3,
      });
    }
    // exact has no length floor.
    expect(await uis("ep", "exact")).toEqual([]);
  });
});
