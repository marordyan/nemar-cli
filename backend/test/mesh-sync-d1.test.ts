/**
 * The MeSH mirror's sync step machine (`runMeshSyncStep`) on Miniflare D1 (the implementation
 * `wrangler --local` runs) with every migration applied, against a `Bun.serve` stand-in for NLM's
 * download directory that serves the committed desc2026 excerpt (14 descriptors, 88 terms) as NLM
 * serves its yearly file. Every step is the exported entry point the admin route and the cron
 * call; nothing in the store or the parser is replaced.
 *
 * Every step passes a fixed `now`, and the stand-in serves the fixture at `desc<now's UTC year>.gz`,
 * so the suite answers the same on any date. `now` sits in March so that 30 days later is the
 * same year (a later year makes the mirror stale, which is a different test).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { meshMirrorFreshness } from "../src/services/mesh/store";
import {
  type MeshSyncOptions,
  type MeshSyncStepResult,
  runMeshSyncStep,
} from "../src/services/mesh/sync";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import {
  MINIFLARE_START_BUDGET_MS,
  keepMiniflareForFile,
  selectOne,
} from "./helpers/miniflare-lifecycle";
import {
  type NlmMeshDownloadStandin,
  startNlmMeshDownloadStandin,
} from "./helpers/nlm-mesh-download-standin";

const FIXTURE_XML = new Uint8Array(
  readFileSync(join(import.meta.dir, "fixtures/mesh/desc2026-excerpt.xml")),
);
const DESCRIPTORS = 14;
const TERMS = 88;
const TEST_FLOORS = { minDescriptors: 1, minTerms: 1, minShareOfActive: 0.9 };
const NOW = new Date("2026-03-02T12:00:00Z");
const YEAR = NOW.getUTCFullYear();
const LAST_MODIFIED = "Wed, 12 Aug 2026 18:33:47 GMT";
const ETAG = '"1008a44-658ddd3fe86cb"';
const DAY = 24 * 60 * 60 * 1000;

let nlm: NlmMeshDownloadStandin;
let counter = 0;
const DB_COUNT = 30;
let db: D1Database;

beforeAll(() => {
  nlm = startNlmMeshDownloadStandin();
});

/**
 * The file's Miniflare with thirty databases. Each test takes the next one in its `beforeEach`; the
 * start resets the count, because a replacement instance has all thirty untouched.
 */
const d1Databases = Object.fromEntries(
  Array.from({ length: DB_COUNT }, (_, i) => [`DB${i + 1}`, `mesh-sync-${i + 1}`]),
);
const kept = keepMiniflareForFile({
  start: () => {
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
    );
  },
  probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
});

afterAll(() => {
  nlm.stop();
});

beforeEach(async () => {
  counter += 1;
  if (counter > DB_COUNT) throw new Error("raise DB_COUNT");
  db = (await kept.current.mf.getD1Database(`DB${counter}`)) as unknown as D1Database;
  nlm.releaseStalled();
  nlm.files.clear();
  nlm.headStatus.clear();
  nlm.getOverride = null;
  nlm.log.length = 0;
  nlm.files.set(YEAR, { xml: FIXTURE_XML, lastModified: LAST_MODIFIED, etag: ETAG });
}, MINIFLARE_START_BUDGET_MS);

function step(opts: MeshSyncOptions = {}): Promise<MeshSyncStepResult> {
  return runMeshSyncStep(
    { DB: db, MESH_DOWNLOAD_BASE_URL: nlm.url },
    { now: NOW, chunkDescriptors: 5, floors: TEST_FLOORS, ...opts },
  );
}

/** Step until a step answers one of `until`, at most `max` steps; every step's name, in order. */
async function stepUntil(
  until: MeshSyncStepResult["step"][],
  opts: MeshSyncOptions = {},
  max = 12,
): Promise<{ steps: string[]; last: MeshSyncStepResult }> {
  const steps: string[] = [];
  for (let i = 0; i < max; i++) {
    const r = await step(opts);
    steps.push(r.step);
    if (until.includes(r.step)) return { steps, last: r };
  }
  throw new Error(`no step in ${until.join(", ")} after ${max} steps: ${steps.join(", ")}`);
}

async function count(sql: string, ...params: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...params)
    .first<{ n: number }>();
  return row?.n ?? -1;
}

const gets = () => nlm.log.filter((r) => r.method === "GET");
const heads = () => nlm.log.filter((r) => r.method === "HEAD").map((r) => r.path);

describe("a full sync from an empty mirror", () => {
  test("checks, loads 5, 5 and 4 records, activates, idles, reloads when forced, purges, and checks again in 30 days", async () => {
    const first = await step();
    expect(first.step).toBe("load_started");
    expect(heads().sort()).toEqual([`/desc${YEAR}.gz`, `/desc${YEAR + 1}.gz`]);
    expect(gets()).toHaveLength(0);
    const g1 = first.generation as number;
    expect(first.state.loading).toMatchObject({
      generation: g1,
      meshYear: YEAR,
      sourceUrl: `${nlm.url}/desc${YEAR}.gz`,
      sourceLastModified: LAST_MODIFIED,
      sourceEtag: ETAG,
      cursor: 0,
    });
    expect(first.state.sync).toMatchObject({
      lastCheckAt: NOW.toISOString(),
      lastCheckOkAt: NOW.toISOString(),
      lastCheckError: null,
      newestSeen: { year: YEAR, lastModified: LAST_MODIFIED, etag: ETAG, at: NOW.toISOString() },
    });

    const cursors: number[] = [];
    let last = first;
    for (const expected of ["loaded_chunk", "loaded_chunk", "activated"]) {
      last = await step();
      expect(last.step).toBe(expected);
      expect(last.generation).toBe(g1);
      cursors.push(last.state.loading?.cursor ?? last.state.active?.cursor ?? -1);
    }
    expect(cursors).toEqual([5, 10, 14]);
    expect(gets()).toHaveLength(3);
    for (const r of nlm.log) expect(r.userAgent).toBe("NEMAR-MeSH/1.0 (+https://nemar.org)");
    const s1 = last.state;
    expect(s1.active).toMatchObject({
      generation: g1,
      state: "active",
      descriptorCount: DESCRIPTORS,
      termCount: TERMS,
    });
    expect(s1.loading).toBeNull();

    // The check is not due: it succeeded a moment ago and the mirror is current.
    nlm.log.length = 0;
    const idle = await step();
    expect(idle.step).toBe("idle");
    expect(nlm.log).toHaveLength(0);

    // Forced, the same file is loaded again as a new generation.
    const forced = await step({ force: true });
    expect(forced.step).toBe("load_started");
    const g2 = forced.generation as number;
    expect(g2).toBeGreaterThan(g1);
    expect((await stepUntil(["activated"])).steps).toEqual([
      "loaded_chunk",
      "loaded_chunk",
      "activated",
    ]);

    // The first generation is retired, and purge steps remove its rows and stamp it.
    const purge = await stepUntil(["idle"]);
    expect(purge.steps).toEqual(["purged", "idle"]);
    expect(await count("SELECT COUNT(*) AS n FROM mesh_descriptors WHERE generation = ?", g1)).toBe(
      0,
    );
    expect(await count("SELECT COUNT(*) AS n FROM mesh_terms WHERE generation = ?", g1)).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM mesh_releases WHERE generation = ? AND state = 'retired' AND purged_at IS NOT NULL",
        g1,
      ),
    ).toBe(1);
    expect(purge.last.state.active?.generation).toBe(g2);

    // Thirty days on, the check is due again, and the unchanged file is not reloaded.
    const later = new Date(NOW.getTime() + 30 * DAY);
    expect((await step({ now: new Date(later.getTime() - 1000) })).step).toBe("idle");
    const checked = await step({ now: later });
    expect(checked.step).toBe("checked_unchanged");
    expect(checked.state.loading).toBeNull();
    expect(checked.state.sync.lastCheckOkAt).toBe(later.toISOString());
    // The file seen is the one seen before, so the moment it was first seen stays.
    expect(checked.state.sync.newestSeen?.at).toBe(NOW.toISOString());
  });

  test("a body served as plain XML without Content-Encoding loads the same", async () => {
    nlm.files.set(YEAR, { xml: FIXTURE_XML, lastModified: LAST_MODIFIED, etag: ETAG, gzip: false });
    const run = await stepUntil(["activated"], { chunkDescriptors: 100 });
    expect(run.steps).toEqual(["load_started", "activated"]);
    expect(run.last.state.active).toMatchObject({ descriptorCount: DESCRIPTORS, termCount: TERMS });
  });

  test("with chunks of 7, two steps write 7 each and a third reads no record and activates", async () => {
    expect((await step({ chunkDescriptors: 7 })).step).toBe("load_started");
    const a = await step({ chunkDescriptors: 7 });
    expect([a.step, a.state.loading?.cursor]).toEqual(["loaded_chunk", 7]);
    const b = await step({ chunkDescriptors: 7 });
    expect([b.step, b.state.loading?.cursor]).toEqual(["loaded_chunk", 14]);
    const c = await step({ chunkDescriptors: 7 });
    expect(c.step).toBe("activated");
    expect(c.detail).toContain("wrote 0 records");
    expect(c.state.active?.descriptorCount).toBe(DESCRIPTORS);
  });

  test("a file for the next year answering 200 makes the check target that year", async () => {
    const nextEtag = '"next-year-etag"';
    nlm.files.set(YEAR + 1, {
      xml: FIXTURE_XML,
      lastModified: "Mon, 16 Nov 2026 10:00:00 GMT",
      etag: nextEtag,
    });
    const r = await step();
    expect(r.step).toBe("load_started");
    expect(r.state.loading).toMatchObject({
      meshYear: YEAR + 1,
      sourceUrl: `${nlm.url}/desc${YEAR + 1}.gz`,
      sourceEtag: nextEtag,
    });
    expect(r.state.sync.newestSeen?.year).toBe(YEAR + 1);
    const done = await stepUntil(["activated"]);
    expect(done.last.state.active?.meshYear).toBe(YEAR + 1);
    expect(gets().every((g) => g.path === `/desc${YEAR + 1}.gz`)).toBe(true);
  });
});

describe("what NLM cannot answer", () => {
  test("a 503 on HEAD fails the check and leaves the last successful check where it was", async () => {
    await stepUntil(["activated"]);
    const okAt = NOW.toISOString();
    const later = new Date(NOW.getTime() + 30 * DAY);
    nlm.headStatus.set(YEAR + 1, 503);
    const r = await step({ now: later });
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("HTTP 503");
    expect(r.state.sync.lastCheckOkAt).toBe(okAt);
    expect(r.state.sync.lastCheckAt).toBe(later.toISOString());
    expect(r.state.sync.lastCheckError).toContain("HTTP 503");
    expect(r.state.loading).toBeNull();
  });

  test("no published year fails the check as no_descriptor_file", async () => {
    nlm.files.clear();
    const r = await step();
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("no_descriptor_file");
    expect(r.state.sync.lastCheckOkAt).toBeNull();
    expect(r.state.loading).toBeNull();
  });
});

describe("a file that changes or breaks during a load", () => {
  test("a changed ETag mid-load abandons; the next steps purge it and check at once", async () => {
    expect((await step()).step).toBe("load_started");
    expect((await step()).step).toBe("loaded_chunk");
    const newEtag = '"1008a44-ffffffffffff"';
    nlm.files.set(YEAR, { xml: FIXTURE_XML, lastModified: LAST_MODIFIED, etag: newEtag });

    const abandoned = await step();
    expect(abandoned.step).toBe("abandoned");
    expect(abandoned.detail).toContain("changed_mid_load");
    expect(abandoned.state.loading).toBeNull();
    expect(abandoned.state.unpurged).toHaveLength(1);
    expect(abandoned.state.unpurged[0]).toMatchObject({
      state: "abandoned",
      lastError: "changed_mid_load",
    });
    // A file that changed is not refused: the next check loads the new one.
    expect(abandoned.state.sync.refused).toBeNull();

    const purged = await step();
    expect(purged.step).toBe("purged");
    expect(purged.state.unpurged).toHaveLength(0);

    // The same `now`: the check is due because the mirror is empty, not because time passed.
    const again = await step();
    expect(again.step).toBe("load_started");
    expect(again.state.loading?.sourceEtag).toBe(newEtag);
  });

  test("a weak ETag on GET for the same file does not abandon", async () => {
    nlm.getOverride = { etag: `W/${ETAG}` };
    const run = await stepUntil(["activated", "abandoned", "failed"]);
    expect(run.steps).toEqual(["load_started", "loaded_chunk", "loaded_chunk", "activated"]);
  });

  test("a body cut short fails as truncated, stays loading, and a later full body completes it", async () => {
    expect((await step()).step).toBe("load_started");
    const text = new TextDecoder().decode(FIXTURE_XML);
    nlm.getOverride = { cutXmlAt: new TextEncoder().encode(text.slice(0, text.length / 2)).length };

    for (let i = 0; i < 2; i++) {
      const r = await step({ chunkDescriptors: 100 });
      expect(r.step).toBe("failed");
      expect(r.detail).toContain("truncated");
      expect(r.state.active).toBeNull();
      expect(r.state.loading).toMatchObject({ state: "loading", cursor: 0 });
      expect(r.state.loading?.lastError).toContain("truncated");
    }
    expect(await count("SELECT COUNT(*) AS n FROM mesh_releases WHERE state = 'active'")).toBe(0);

    nlm.getOverride = null;
    const done = await step({ chunkDescriptors: 100 });
    expect(done.step).toBe("activated");
    expect(done.state.active).toMatchObject({ descriptorCount: DESCRIPTORS, lastError: null });
  });

  test("a GET answering 500 fails the step and leaves the release loading", async () => {
    expect((await step()).step).toBe("load_started");
    nlm.getOverride = { status: 500 };
    const r = await step();
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("HTTP 500");
    expect(r.state.loading?.lastError).toContain("HTTP 500");
    nlm.getOverride = null;
    expect((await stepUntil(["activated"])).steps).toEqual([
      "loaded_chunk",
      "loaded_chunk",
      "activated",
    ]);
  });

  test("a body that is not descriptor XML abandons the load and refuses the file", async () => {
    nlm.files.set(YEAR, {
      xml: new TextEncoder().encode("<html><body>Maintenance</body></html>"),
      lastModified: LAST_MODIFIED,
      etag: ETAG,
    });
    expect((await step()).step).toBe("load_started");
    const r = await step();
    expect(r.step).toBe("abandoned");
    expect(r.detail).toContain("not_descriptor_xml");
    expect(r.state.sync.refused).toMatchObject({ year: YEAR, reason: "not_descriptor_xml" });
  });
});

describe("a refused file", () => {
  test("with the production floors the load is refused, recorded, skipped unforced, and reloaded forced", async () => {
    const prod: MeshSyncOptions = { floors: undefined, chunkDescriptors: 100 };
    nlm.files.set(YEAR, {
      xml: FIXTURE_XML,
      lastModified: LAST_MODIFIED,
      etag: `W/${ETAG}`,
    });
    const run = await stepUntil(["activation_refused"], prod);
    expect(run.steps).toEqual(["load_started", "activation_refused"]);
    expect(run.last.detail).toContain("below_min_descriptors");
    expect(run.last.state.active).toBeNull();
    expect(run.last.state.unpurged[0]).toMatchObject({
      state: "abandoned",
      lastError: "below_min_descriptors",
    });
    expect(run.last.state.sync.refused).toEqual({
      year: YEAR,
      lastModified: LAST_MODIFIED,
      etag: ETAG,
      reason: "below_min_descriptors",
      at: NOW.toISOString(),
    });

    expect((await step(prod)).step).toBe("purged");
    const later = new Date(NOW.getTime() + DAY);
    const skipped = await step({ ...prod, now: later });
    expect(skipped.step).toBe("skipped_refused");
    expect(skipped.state.loading).toBeNull();
    expect(skipped.state.sync.lastCheckOkAt).toBe(later.toISOString());

    const forced = await step({ ...prod, now: later, force: true });
    expect(forced.step).toBe("load_started");
    expect(forced.state.sync.refused?.reason).toBe("below_min_descriptors");
  });

  test("a different file clears the refusal when its load activates", async () => {
    await stepUntil(["activation_refused"], { floors: undefined, chunkDescriptors: 100 });
    nlm.files.set(YEAR, { xml: FIXTURE_XML, lastModified: LAST_MODIFIED, etag: '"another"' });
    const run = await stepUntil(["activated", "skipped_refused"], { chunkDescriptors: 100 });
    expect(run.steps).toEqual(["purged", "load_started", "activated"]);
    expect(run.last.state.sync.refused).toBeNull();
  });
});

/** The fixture with one substitution, which must apply exactly once. */
function fixtureWith(from: string, to: string): Uint8Array {
  const text = new TextDecoder().decode(FIXTURE_XML);
  const at = text.indexOf(from);
  if (at === -1) throw new Error(`the fixture holds no ${from}`);
  return new TextEncoder().encode(`${text.slice(0, at)}${to}${text.slice(at + from.length)}`);
}

describe("a malformed file ends the load", () => {
  test("a record without a UI abandons the load as malformed_record and refuses the file", async () => {
    nlm.files.set(YEAR, {
      xml: fixtureWith("<DescriptorUI>D000001</DescriptorUI>", "<DescriptorUI></DescriptorUI>"),
      lastModified: LAST_MODIFIED,
      etag: ETAG,
    });
    expect((await step()).step).toBe("load_started");
    const r = await step();
    expect(r.step).toBe("abandoned");
    expect(r.detail).toContain("malformed_record");
    expect(r.state.loading).toBeNull();
    expect(r.state.sync.refused).toMatchObject({
      year: YEAR,
      etag: ETAG,
      reason: "malformed_record",
    });
  });

  test("a record whose label is not among its terms abandons the load as malformed_record", async () => {
    nlm.files.set(YEAR, {
      xml: fixtureWith("<String>Calcimycin</String>", "<String>Calcimycin Withdrawn</String>"),
      lastModified: LAST_MODIFIED,
      etag: ETAG,
    });
    expect((await step()).step).toBe("load_started");
    const r = await step();
    expect(r.step).toBe("abandoned");
    expect(r.detail).toContain("does not list its label");
    expect(r.state.unpurged[0]).toMatchObject({
      state: "abandoned",
      lastError: "malformed_record",
    });
    expect(r.state.sync.refused).toMatchObject({ year: YEAR, reason: "malformed_record" });
  });
});

describe("gzip bytes no runtime decoded", () => {
  test("a gzip body sent without Content-Encoding is decompressed by the parser and loads", async () => {
    nlm.files.set(YEAR, {
      xml: FIXTURE_XML,
      lastModified: LAST_MODIFIED,
      etag: ETAG,
      contentEncoding: false,
    });
    const run = await stepUntil(["activated", "failed", "abandoned"], { chunkDescriptors: 100 });
    expect(run.steps).toEqual(["load_started", "activated"]);
    expect(run.last.state.active).toMatchObject({ descriptorCount: DESCRIPTORS, termCount: TERMS });
  });

  test("a cut gzip body fails, stays loading with its error, and a later full body completes", async () => {
    nlm.files.set(YEAR, {
      xml: FIXTURE_XML,
      lastModified: LAST_MODIFIED,
      etag: ETAG,
      contentEncoding: false,
    });
    expect((await step()).step).toBe("load_started");
    const compressed = Bun.gzipSync(FIXTURE_XML).byteLength;
    nlm.getOverride = { cutBodyAt: Math.floor(compressed / 2) };
    const r = await step({ chunkDescriptors: 100 });
    expect(r.step).toBe("failed");
    expect(r.state.active).toBeNull();
    expect(r.state.loading).toMatchObject({ state: "loading", cursor: 0 });
    expect(r.state.loading?.lastError).toBeTruthy();

    nlm.getOverride = null;
    const done = await step({ chunkDescriptors: 100 });
    expect(done.step).toBe("activated");
    expect(done.state.active).toMatchObject({ descriptorCount: DESCRIPTORS, lastError: null });
  });
});

describe("a server that does not answer", () => {
  const timeouts = { probeMs: 300, downloadMs: 300 };

  test("a HEAD that never answers times out, and the check fails", async () => {
    nlm.headStatus.set(YEAR + 1, "stall");
    const r = await step({ timeouts });
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("timeout");
    expect(r.state.sync.lastCheckOkAt).toBeNull();
    expect(r.state.loading).toBeNull();
  });

  test("a GET that never answers times out; the release stays loading", async () => {
    expect((await step({ timeouts })).step).toBe("load_started");
    nlm.getOverride = { stall: "headers" };
    const r = await step({ timeouts });
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("timeout");
    expect(r.state.loading?.lastError).toContain("timeout");
  });

  test("a GET that stalls mid-body times out over the whole read, and never activates", async () => {
    expect((await step({ timeouts })).step).toBe("load_started");
    nlm.getOverride = { stall: "body" };
    const r = await step({ timeouts, chunkDescriptors: 100 });
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("timeout");
    expect(r.state.active).toBeNull();
    expect(r.state.loading).toMatchObject({ state: "loading", cursor: 0 });
    nlm.releaseStalled();
    nlm.getOverride = null;
    expect((await step({ timeouts, chunkDescriptors: 100 })).step).toBe("activated");
  });
});

describe("the file is gone", () => {
  test("a GET answering 410 abandons the release as source_gone, and the mirror checks again", async () => {
    expect((await step()).step).toBe("load_started");
    nlm.getOverride = { status: 410 };
    const r = await step();
    expect(r.step).toBe("abandoned");
    expect(r.detail).toContain("source_gone");
    expect(r.state.unpurged[0]).toMatchObject({ state: "abandoned", lastError: "source_gone" });
    expect(r.state.sync.refused).toBeNull();
    nlm.getOverride = null;
    expect((await stepUntil(["load_started"])).steps).toEqual(["purged", "load_started"]);
  });
});

describe("January, before NLM publishes the new year", () => {
  test("the served year is probed too: the check finds it unchanged, and loads the new year once it appears", async () => {
    await stepUntil(["activated"]);
    const january = new Date(Date.UTC(YEAR + 1, 0, 2, 5, 20));
    nlm.log.length = 0;
    const r = await step({ now: january });
    expect(r.step).toBe("checked_unchanged");
    expect(heads().sort()).toEqual([
      `/desc${YEAR}.gz`,
      `/desc${YEAR + 1}.gz`,
      `/desc${YEAR + 2}.gz`,
    ]);
    expect(meshMirrorFreshness(r.state, january)).toEqual({
      status: "stale",
      reasons: ["behind_year"],
    });

    nlm.files.set(YEAR + 1, {
      xml: FIXTURE_XML,
      lastModified: "Mon, 16 Nov 2026 10:00:00 GMT",
      etag: '"next-year"',
    });
    const next = await step({ now: january });
    expect(next.step).toBe("load_started");
    expect(next.state.loading?.meshYear).toBe(YEAR + 1);
  });

  test("a served year above the UTC year is never rolled back to an older file", async () => {
    nlm.files.set(YEAR + 1, {
      xml: FIXTURE_XML,
      lastModified: "Mon, 16 Nov 2026 10:00:00 GMT",
      etag: '"next-year"',
    });
    const loaded = await stepUntil(["activated"]);
    expect(loaded.last.state.active?.meshYear).toBe(YEAR + 1);

    // The served year's file now redirects, while the UTC year's file is still published.
    nlm.files.delete(YEAR + 1);
    const later = new Date(NOW.getTime() + 31 * DAY);
    nlm.log.length = 0;
    const r = await step({ now: later });
    expect(r.step).not.toBe("load_started");
    expect(r.step).toBe("failed");
    expect(r.detail).toContain("no_descriptor_file");
    expect(heads()).not.toContain(`/desc${YEAR}.gz`);
    expect(r.state.loading).toBeNull();
    expect(r.state.active?.meshYear).toBe(YEAR + 1);
  });
});
