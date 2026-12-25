/**
 * `validateMeshTerms` answers from the local MeSH mirror whenever the mirror can decide, and asks
 * NLM (then OLS4) only when the mirror is empty, failing, or stale and missed.
 *
 * The mirror is Miniflare D1 with every migration applied and the committed desc2026 excerpt
 * served through the production store functions. NLM and OLS4 are local `Bun.serve` stand-ins
 * reached through `nlmBaseUrl` and `olsBaseUrl` that count every request.
 *
 * CI TIER: unit-pure. Offline: the only network is loopback.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import type { NemarMetadataV2 } from "../../shared/datacite-constants";
import { validateMeshTerms } from "../src/services/llm-enrich";
import { loadMeshFixture } from "./helpers/mesh-mirror";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne } from "./helpers/miniflare-lifecycle";

const NOW = new Date("2026-12-03T12:00:00Z");
// The mirror holds desc2026, so in 2027 it is behind the year and therefore stale.
const IN_2027 = new Date("2027-02-01T12:00:00Z");
const EEG_URI = "http://id.nlm.nih.gov/mesh/D004569";
const NONSENSE = "BrainWaveStuff123NotReal";

type Answer = () => Response;
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const down: Answer = () => new Response("down", { status: 503 });

let nlmAnswer: Answer = () => json(200, []);
let olsAnswer: Answer = () => json(200, { response: { docs: [], numFound: 0, start: 0 } });
let nlmRequests = 0;
let olsRequests = 0;

const nlmServer = Bun.serve({
  port: 0,
  fetch() {
    nlmRequests++;
    return nlmAnswer();
  },
});
const olsServer = Bun.serve({
  port: 0,
  fetch() {
    olsRequests++;
    return olsAnswer();
  },
});
const live = {
  nlmBaseUrl: `http://127.0.0.1:${nlmServer.port}`,
  olsBaseUrl: `http://127.0.0.1:${olsServer.port}`,
};

let mf: Miniflare;
let loaded: D1Database;
let empty: D1Database;
let ambiguous: D1Database;

/**
 * The file's Miniflare: three databases with every migration applied. The start runs again on a
 * replacement, and each test reads the live handles in its `beforeEach`.
 */
const d1Databases = {
  DB1: "mesh-validate-1",
  DB2: "mesh-validate-2",
  DB3: "mesh-validate-3",
  DB4: "mesh-validate-4",
};
const kept = keepMiniflareForFile({
  start: () =>
    startMiniflareWithD1Template(
      [d1Databases.DB1, d1Databases.DB2, d1Databases.DB4],
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases,
        }),
      async (mf) => {
        const loadedDb = (await mf.getD1Database("DB1")) as unknown as D1Database;
        await loadMeshFixture(loadedDb, NOW);
        const emptyDb = (await mf.getD1Database("DB2")) as unknown as D1Database;
        const ambiguousDb = (await mf.getD1Database("DB4")) as unknown as D1Database;
        // desc2026 has no entry term naming two descriptors, so the second owner of "EEG" is synthetic;
        // its label holds "EEG" as a whole word, so a substring rung would have corrected to it.
        await loadMeshFixture(ambiguousDb, NOW, [
          {
            ui: "D999999",
            label: "EEG Synthetic Montage",
            terms: ["EEG Synthetic Montage", "EEG"],
          },
        ]);
        return { loaded: loadedDb, empty: emptyDb, ambiguous: ambiguousDb };
      },
    ),
  probe: ({ loaded }) => selectOne(loaded),
});

afterAll(() => {
  nlmServer.stop(true);
  olsServer.stop(true);
});

beforeEach(() => {
  ({ mf, loaded, empty, ambiguous } = kept.current);
  nlmRequests = 0;
  olsRequests = 0;
  nlmAnswer = () => json(200, []);
  olsAnswer = () => json(200, { response: { docs: [], numFound: 0, start: 0 } });
});

function meta(...keywords: NonNullable<NemarMetadataV2["keywords"]>): NemarMetadataV2 {
  return { version: "2.0", keywords };
}

describe("a current mirror decides alone", () => {
  test("an entry term is corrected to its preferred label, without asking NLM", async () => {
    const { metadata, log } = await validateMeshTerms(
      meta({ term: "EEG", subject_scheme: "MeSH" }),
      {
        ...live,
        db: loaded,
        now: NOW,
      },
    );
    expect(metadata.keywords).toEqual([
      {
        term: "Electroencephalography",
        subject_scheme: "MeSH",
        scheme_uri: "https://id.nlm.nih.gov/mesh/",
        value_uri: EEG_URI,
      },
    ]);
    expect(log).toEqual([
      {
        term: "EEG",
        original_scheme: "MeSH",
        action: "corrected",
        mesh_label: "Electroencephalography",
        mesh_uri: EEG_URI,
        source: "mirror",
      },
    ]);
    expect(nlmRequests).toBe(0);
    expect(olsRequests).toBe(0);
  });

  test("a preferred label is confirmed, keeping the keyword's other fields", async () => {
    const { metadata, log } = await validateMeshTerms(
      meta({ term: "electroencephalography", subject_scheme: "MeSH", scheme_uri: "x" }),
      { ...live, db: loaded, now: NOW },
    );
    expect(metadata.keywords).toEqual([
      {
        term: "Electroencephalography",
        subject_scheme: "MeSH",
        scheme_uri: "x",
        value_uri: EEG_URI,
      },
    ]);
    expect(log[0]).toMatchObject({ action: "confirmed", source: "mirror", mesh_uri: EEG_URI });
    expect(nlmRequests).toBe(0);
  });

  test("a miss strips the scheme with source mirror, without asking NLM", async () => {
    const { metadata, log } = await validateMeshTerms(
      meta({ term: NONSENSE, subject_scheme: "MeSH" }),
      { ...live, db: loaded, now: NOW },
    );
    expect(metadata.keywords).toEqual([{ term: NONSENSE }]);
    expect(log).toEqual([
      { term: NONSENSE, original_scheme: "MeSH", action: "scheme_removed", source: "mirror" },
    ]);
    expect(nlmRequests).toBe(0);
    expect(olsRequests).toBe(0);
  });
});

describe("an entry term of several descriptors is left alone", () => {
  test("the keyword is kept as given and unchecked, and no live source is asked", async () => {
    const input = { term: "EEG", subject_scheme: "MeSH" };
    const { metadata, log } = await validateMeshTerms(meta({ ...input }), {
      ...live,
      db: ambiguous,
      now: NOW,
    });
    expect(metadata.keywords).toEqual([input]);
    expect(log).toEqual([
      {
        term: "EEG",
        original_scheme: "MeSH",
        action: "unchecked",
        reason: "mirror: ambiguous_entry",
      },
    ]);
    expect(nlmRequests).toBe(0);
    expect(olsRequests).toBe(0);
  });
});

describe("the live sources are asked when the mirror cannot decide", () => {
  test("a stale mirror's miss goes to NLM, which decides", async () => {
    const { log } = await validateMeshTerms(meta({ term: NONSENSE, subject_scheme: "MeSH" }), {
      ...live,
      db: loaded,
      now: IN_2027,
    });
    // NLM answers exact and then contains with an empty list; one lookup is those two queries.
    expect(nlmRequests).toBe(2);
    expect(log).toEqual([
      { term: NONSENSE, original_scheme: "MeSH", action: "scheme_removed", source: "nlm" },
    ]);
  });

  test("a stale mirror's hit still decides", async () => {
    const { log } = await validateMeshTerms(meta({ term: "EEG", subject_scheme: "MeSH" }), {
      ...live,
      db: loaded,
      now: IN_2027,
    });
    expect(log[0]).toMatchObject({ action: "corrected", source: "mirror" });
    expect(nlmRequests).toBe(0);
  });

  test("with an empty mirror, NLM decides", async () => {
    nlmAnswer = () => json(200, [{ resource: EEG_URI, label: "Electroencephalography" }]);
    const { log } = await validateMeshTerms(meta({ term: "EEG", subject_scheme: "MeSH" }), {
      ...live,
      db: empty,
      now: NOW,
    });
    expect(nlmRequests).toBe(1);
    expect(log).toEqual([
      {
        term: "EEG",
        original_scheme: "MeSH",
        action: "corrected",
        mesh_label: "Electroencephalography",
        mesh_uri: EEG_URI,
        source: "nlm",
      },
    ]);
  });

  test("with an empty mirror and both live sources down, the keyword is kept unchecked", async () => {
    nlmAnswer = down;
    olsAnswer = down;
    const input = { term: "EEG", subject_scheme: "MeSH" };
    const { metadata, log } = await validateMeshTerms(meta({ ...input }), {
      ...live,
      db: empty,
      now: NOW,
    });
    expect(metadata.keywords).toEqual([input]);
    expect(log).toEqual([
      {
        term: "EEG",
        original_scheme: "MeSH",
        action: "unchecked",
        reason: "mirror: mirror_empty; nlm: HTTP 503; ols4: HTTP 503",
      },
    ]);
  });

  test("a mirror whose state cannot be read falls back with its error as the first reason", async () => {
    const broken = (await mf.getD1Database("DB3")) as unknown as D1Database;
    // No migrations: the mirror's tables do not exist.
    nlmAnswer = down;
    olsAnswer = down;
    const { log } = await validateMeshTerms(meta({ term: "EEG", subject_scheme: "MeSH" }), {
      ...live,
      db: broken,
      now: NOW,
    });
    expect(log[0].action).toBe("unchecked");
    expect(log[0].reason).toStartWith("mirror: mirror_error: ");
    expect(log[0].reason).toEndWith("; nlm: HTTP 503; ols4: HTTP 503");
  });

  test("without a database the live chain runs as before, with no mirror reason", async () => {
    nlmAnswer = down;
    olsAnswer = down;
    const { log } = await validateMeshTerms(meta({ term: "EEG", subject_scheme: "MeSH" }), live);
    expect(log[0]).toEqual({
      term: "EEG",
      original_scheme: "MeSH",
      action: "unchecked",
      reason: "nlm: HTTP 503; ols4: HTTP 503",
    });
  });
});
