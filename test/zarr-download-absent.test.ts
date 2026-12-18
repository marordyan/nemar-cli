/**
 * The `events` group and the absent-fill exceptions of the Zarr downloader (epic #20, phase 3.1).
 *
 * The converter writes with zarr's default `write_empty_chunks=False`, so a chunk or shard that
 * is entirely fill value is never stored and S3 answers 403 for its key. Two COMPATIBILITY
 * HEURISTICS accept such a 403 (a chunk of an `events/*` array; any chunk of a group whose scales
 * are all 0 or 1 and whose first level-0 shard is absent too). They are not a guarantee, and
 * these tests say what they accept and, as much, what they must still refuse. Producer digests
 * (#3020) take precedence over them.
 *
 * Real zarr-python stores (uv), the S3 stand-in, real files; no mocks.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storeRecordsPath } from "../shared/contract/zarr-download";
import { Gate } from "./helpers/s3-standin";
import { md5 } from "./helpers/zarr-dataset-standin";
import {
  ID,
  STORES,
  createHarness,
  dataFiles,
  onlyVersionDir,
  ready,
  spec,
  store,
} from "./helpers/zarr-download-harness";

const S = {
  zeroDuration: store("sub-10"),
  constantOnes: store("sub-11"),
  noEvents: store("sub-12"),
  eventsMissing: store("sub-13"),
  eventsInvalid: store("sub-14"),
  constantZeros: store("sub-15"),
  onesNoise: store("sub-16"),
  zerosNoise: store("sub-17"),
};
const ALL = Object.values(S);
const h = createHarness({
  extra: [
    spec(S.zeroDuration.zarr, 10, { zero_duration: true }),
    spec(S.constantOnes.zarr, 11, { constant_group: true }),
    spec(S.noEvents.zarr, 12, { n_events: 0 }),
    spec(S.eventsMissing.zarr, 13, { n_events: "missing" }),
    spec(S.eventsInvalid.zarr, 14, { n_events: "invalid" }),
    spec(S.constantZeros.zarr, 15, { constant_group: true, scale: "zeros" }),
    spec(S.onesNoise.zarr, 16, { scale: "ones" }),
    spec(S.zerosNoise.zarr, 17, { scale: "zeros" }),
  ],
  published: [...STORES, ...ALL],
});

const only = (s: { path: string }) => ({
  filters: { subjects: s.path.split("/")[0] as string },
});
const COMPARE = join(import.meta.dir, "helpers/zarr_compare.py");
const key = (zarr: string, rel: string) => `${ID}/zarr/${zarr}/${rel}`;
const PUBLISHED_AT = Date.parse("2026-12-10T12:00:00Z");

/** zarr-python reads of the downloaded store and of the source store, array by array. */
async function compareWithSource(dir: string, zarr: string) {
  const p = Bun.spawn(
    [
      "uv",
      "run",
      "--quiet",
      "--no-project",
      "--python",
      "3.12",
      "--with",
      "zarr",
      "python",
      "-I",
      COMPARE,
      join(dir, zarr),
      join(h.src, zarr),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  expect(await p.exited, err).toBe(0);
  return JSON.parse(out) as { compared: string[]; mismatches: string[]; errors: string[] };
}

/** Rewrite one document the stand-in serves (before the run reads it). */
function patchDoc(zarr: string, rel: string, change: (doc: Record<string, unknown>) => void): void {
  const k = key(zarr, rel);
  const doc = JSON.parse(new TextDecoder().decode(h.stand.files.get(k)));
  change(doc);
  h.stand.put(k, new TextEncoder().encode(JSON.stringify(doc)), { lastModified: PUBLISHED_AT });
}
const withDigests = (digests: Record<string, string>) => (doc: Record<string, unknown>) => {
  doc.attributes = { ...(doc.attributes as object), chunk_digests: digests };
};

const absentRecords = (dir: string, zarr: string) =>
  h.recordsOf(dir, zarr).objects.filter((o) => o.algorithm === "absent-fill");

describe.skipIf(!ready)("the events group", () => {
  test("an ordinary store: group, arrays and chunks are downloaded byte-identical, and gate both flags", async () => {
    const r = await h.run({ selection: only(STORES[0] as { path: string }) });
    expect(r).toMatchObject({ outcome: "complete", absentFillKeys: 0 });
    const zarr = (STORES[0] as { zarr: string }).zarr;
    const files = dataFiles(r.versionDir).filter((f) => f.startsWith(`${zarr}/events/`));
    expect(files.sort()).toEqual(
      [
        "zarr.json",
        "onset/zarr.json",
        "onset/c/0",
        "duration/zarr.json",
        "duration/c/0",
        "code/zarr.json",
        "code/c/0",
      ]
        .map((f) => `${zarr}/events/${f}`)
        .sort(),
    );
    h.expectIdenticalToServer(r.versionDir);
    expect(h.recordsOf(r.versionDir, zarr).objects.some((o) => o.key === "events/onset/c/0")).toBe(
      true,
    );
  });

  test("n_events 0: complete with only events/zarr.json, and no array is requested", async () => {
    const r = await h.run({ selection: only(S.noEvents) });
    expect(r.outcome).toBe("complete");
    const zarr = S.noEvents.zarr;
    const asked = h.stand
      .requests("", "GET")
      .map((q) => q.key)
      .filter((k) => k.startsWith(`${ID}/zarr/${zarr}/events/`));
    expect(asked).toEqual([key(zarr, "events/zarr.json")]);
    expect(dataFiles(r.versionDir).filter((f) => f.startsWith(`${zarr}/events/`))).toEqual([
      `${zarr}/events/zarr.json`,
    ]);
    expect(h.manifestOf(r.versionDir).stores[0]).toMatchObject({
      state: "complete",
      level0_complete: true,
    });
    expect((await compareWithSource(r.versionDir, zarr)).mismatches).toEqual([]);
  });

  test("n_events missing, or not an integer: invalid metadata, the store fails planning and nothing is read as 0", async () => {
    for (const s of [S.eventsMissing, S.eventsInvalid]) {
      const r = await h.run({ selection: only(s) });
      expect(r.outcome, s.zarr).toBe("partial");
      expect(r.stores[0]).toMatchObject({ state: "failed", level0_complete: false });
      expect(r.errors.join(" ")).toMatch(/n_events/);
      expect(r.filesFetched).toBe(0);
    }
  });
});

describe.skipIf(!ready)("legitimate absent chunks (compatibility heuristics)", () => {
  test("an all-zero events/duration array whose chunk was never written: complete, recorded absent-fill, reads equal the source", async () => {
    const zarr = S.zeroDuration.zarr;
    expect(h.stand.files.has(key(zarr, "events/duration/c/0"))).toBe(false); // really absent
    const r = await h.run({ selection: only(S.zeroDuration) });
    expect(r.outcome).toBe("complete");
    expect(r.absentFillKeys).toBe(1);
    const records = absentRecords(r.versionDir, zarr);
    expect(records).toMatchObject([
      { key: "events/duration/c/0", size: 0, algorithm: "absent-fill" },
    ]);
    expect(existsSync(join(r.versionDir, zarr, "events/duration/c/0"))).toBe(false);
    expect(h.manifestOf(r.versionDir).stores[0]).toMatchObject({
      state: "complete",
      level0_complete: true,
    });
    const cmp = await compareWithSource(r.versionDir, zarr);
    expect(cmp.errors).toEqual([]);
    expect(cmp.mismatches).toEqual([]);
    expect(cmp.compared).toContain("events/duration");
    // no retries: one GET of the key, one re-check of the index
    expect(h.stand.requests(key(zarr, "events/duration/c/0"), "GET")).toHaveLength(1);
  });

  for (const [name, s] of [
    ["scale 1", S.constantOnes],
    ["scale 0", S.constantZeros],
  ] as const) {
    test(`a group of constant channels (${name}, no shard and no view chunk written): complete, absent-fill records, reads equal the source`, async () => {
      const zarr = s.zarr;
      const r = await h.run({ selection: only(s) });
      expect(r.outcome).toBe("complete");
      const keys = absentRecords(r.versionDir, zarr)
        .map((o) => o.key)
        .sort();
      // 3 level-0 shards, 1 chunk of each of 2 view levels, and the events chunk is written
      expect(keys).toEqual([
        "eeg_250hz/0/c/0/0",
        "eeg_250hz/0/c/0/1",
        "eeg_250hz/0/c/0/2",
        "eeg_250hz/view/1/c/0/0/0",
        "eeg_250hz/view/2/c/0/0/0",
      ]);
      expect(r.absentFillKeys).toBe(5);
      expect(
        dataFiles(r.versionDir).filter((f) => f.includes("/c/") && !f.includes("/events/")),
      ).toEqual([]);
      expect(h.manifestOf(r.versionDir).stores[0]).toMatchObject({
        state: "complete",
        level0_complete: true,
      });
      const cmp = await compareWithSource(r.versionDir, zarr);
      expect(cmp.errors).toEqual([]);
      expect(cmp.mismatches).toEqual([]);
    });
  }

  test("resume trusts an absent-fill record: no request for the key, and the count is kept", async () => {
    const first = await h.run({ selection: only(S.zeroDuration) });
    h.stand.requestLog.length = 0;
    const again = await h.run({ selection: only(S.zeroDuration) });
    expect(again).toMatchObject({ outcome: "complete", filesFetched: 0, absentFillKeys: 1 });
    expect(h.stand.requests(key(S.zeroDuration.zarr, "events/duration/c/0"))).toEqual([]);
    expect(first.versionDir).toBe(again.versionDir);
  });

  test("a file found at the path of an absent-fill record is not trusted: it is removed and the key asked again", async () => {
    const zarr = S.zeroDuration.zarr;
    const first = await h.run({ selection: only(S.zeroDuration) });
    const stray = join(first.versionDir, zarr, "events/duration/c/0");
    writeFileSync(stray, "not a chunk");
    const again = await h.run({ selection: only(S.zeroDuration) });
    expect(again).toMatchObject({ outcome: "complete", absentFillKeys: 1, filesFetched: 0 });
    expect(existsSync(stray)).toBe(false);
  });

  test("the size report counts absent-fill keys as no bytes: bytes fetched are the files only", async () => {
    const r = await h.run({ selection: only(S.constantOnes) });
    expect(r.bytesFetched).toBe(
      dataFiles(r.versionDir)
        .filter((f) => f.startsWith(`${S.constantOnes.zarr}/`) && !f.endsWith("zarr.json"))
        .reduce((n, f) => n + (h.stand.files.get(`${ID}/zarr/${f}`)?.length ?? 0), 0),
    );
  });
});

describe.skipIf(!ready)("unexpected absences still fail, index unchanged", () => {
  const failed = (r: Awaited<ReturnType<typeof h.run>>, zarr: string, level0Complete = false) => {
    expect(r.outcome).not.toBe("complete");
    expect(r.absentFillKeys).toBe(0);
    expect(r.stores.find((s) => s.zarr === zarr)).toMatchObject({
      state: "failed",
      level0_complete: level0Complete,
    });
    expect(r.errors.join(" ")).toMatch(/403/);
  };

  test("an ordinary signal shard deleted from a normal group", async () => {
    const zarr = (STORES[0] as { zarr: string }).zarr;
    h.stand.remove(key(zarr, "eeg_250hz/0/c/0/1"));
    failed(await h.run({ selection: only(STORES[0] as { path: string }) }), zarr);
  });

  test("a non-constant group (varying scales) whose FIRST shard is missing", async () => {
    const zarr = (STORES[0] as { zarr: string }).zarr;
    h.stand.remove(key(zarr, "eeg_250hz/0/c/0/0"));
    failed(await h.run({ selection: only(STORES[0] as { path: string }) }), zarr);
  });

  for (const [name, s] of [
    ["scale 1", S.onesNoise],
    ["scale 0", S.zerosNoise],
  ] as const) {
    test(`a group with ${name} on every channel whose first shard is present but another is missing`, async () => {
      h.stand.remove(key(s.zarr, "eeg_250hz/0/c/0/2"));
      failed(await h.run({ selection: only(s) }), s.zarr);
    });

    test(`a group with ${name} whose first shard is absent too is accepted (the heuristic's own condition)`, async () => {
      for (const k of [...h.stand.files.keys()].filter(
        (k) => k.startsWith(`${ID}/zarr/${s.zarr}/eeg_250hz/`) && k.includes("/c/"),
      ))
        h.stand.remove(k);
      const r = await h.run({ selection: only(s) });
      expect(r.outcome).toBe("complete");
      expect(r.absentFillKeys).toBe(5);
    });
  }

  test("a view chunk of a non-constant group is never accepted", async () => {
    const zarr = (STORES[0] as { zarr: string }).zarr;
    h.stand.remove(key(zarr, "eeg_250hz/view/1/c/0/0/0"));
    // level 0 itself is complete and says so; the store is not
    failed(await h.run({ selection: only(STORES[0] as { path: string }) }), zarr, true);
  });

  test("the failed store keeps its other objects and nothing partial: a rerun with the key back completes", async () => {
    const zarr = (STORES[0] as { zarr: string }).zarr;
    const k = key(zarr, "eeg_250hz/0/c/0/1");
    const bytes = h.stand.files.get(k) as Uint8Array;
    h.stand.remove(k);
    const first = await h.run({ selection: only(STORES[0] as { path: string }) });
    expect(first.outcome).not.toBe("complete");
    h.expectIdenticalToServer(first.versionDir);
    h.stand.put(k, bytes, { lastModified: PUBLISHED_AT });
    const again = await h.run({ selection: only(STORES[0] as { path: string }) });
    expect(again.outcome).toBe("complete");
    h.expectIdenticalToServer(again.versionDir);
  });
});

describe.skipIf(!ready)("producer digests take precedence", () => {
  const stale = `md5:${"0".repeat(32)}`;

  test("a digest naming an events chunk that answers 403 fails, although the events heuristic would accept it", async () => {
    const zarr = S.zeroDuration.zarr;
    patchDoc(zarr, "events/duration/zarr.json", withDigests({ "c/0": stale }));
    const r = await h.run({ selection: only(S.zeroDuration) });
    expect(r.outcome).not.toBe("complete");
    expect(r.absentFillKeys).toBe(0);
    expect(r.errors.join(" ")).toMatch(/403/);
    expect(absentRecords(r.versionDir, zarr)).toEqual([]);
  });

  test("a digest naming the first shard of an all-constant group fails, although the group heuristic would accept it", async () => {
    const zarr = S.constantOnes.zarr;
    patchDoc(zarr, "eeg_250hz/0/zarr.json", withDigests({ "c/0/0": stale }));
    const r = await h.run({ selection: only(S.constantOnes) });
    expect(r.outcome).not.toBe("complete");
    expect(r.errors.join(" ")).toMatch(/403/);
    expect(r.stores[0]).toMatchObject({ state: "failed" });
    // the heuristic is not consulted for the array that carries digests: only c/0/0 is asked
    expect(
      h.stand
        .requests(key(zarr, "eeg_250hz/0/c/"), "GET")
        .map((q) => q.key.slice(key(zarr, "").length)),
    ).not.toContain("eeg_250hz/0/c/0/1");
  });

  test("a key the digests do not name is never requested, even when the array's layout derives it", async () => {
    const zarr = (STORES[0] as { zarr: string }).zarr;
    const onsetKey = "events/onset/c/0";
    patchDoc(
      zarr,
      "eeg_250hz/0/zarr.json",
      withDigests({
        "c/0/0": md5(h.stand.files.get(key(zarr, "eeg_250hz/0/c/0/0")) as Uint8Array),
        "c/0/1": md5(h.stand.files.get(key(zarr, "eeg_250hz/0/c/0/1")) as Uint8Array),
      }),
    );
    const r = await h.run({ selection: only(STORES[0] as { path: string }) });
    expect(r.outcome).toBe("complete");
    expect(h.stand.requests(key(zarr, "eeg_250hz/0/c/0/2"))).toEqual([]);
    expect(existsSync(join(r.versionDir, zarr, "eeg_250hz/0/c/0/2"))).toBe(false);
    expect(h.stand.requests(key(zarr, onsetKey), "GET")).toHaveLength(1); // other arrays unaffected
    // md5-producer is the algorithm of the named chunks
    expect(
      h
        .recordsOf(r.versionDir, zarr)
        .objects.filter((o) => o.key.startsWith("eeg_250hz/0/c/"))
        .map((o) => o.algorithm),
    ).toEqual(["md5-producer", "md5-producer"]);
  });
});

describe.skipIf(!ready)("the first-shard probe", () => {
  test("a probe that failed with a network error is not remembered: a later ask runs it again", async () => {
    const s = S.constantOnes;
    const first = await h.run({ selection: only(s) });
    expect(first.absentFillKeys).toBe(5);
    // Forget the record of the second shard only: the first stays trusted (never requested),
    // so the second shard's own 403 is followed by a probe of the first shard.
    const recordsPath = join(first.versionDir, storeRecordsPath(s.zarr));
    const records = JSON.parse(readFileSync(recordsPath, "utf8"));
    records.objects = records.objects.filter((o: { key: string }) => o.key !== "eeg_250hz/0/c/0/1");
    chmodSync(recordsPath, 0o644);
    writeFileSync(recordsPath, JSON.stringify(records));
    const probed = key(s.zarr, "eeg_250hz/0/c/0/0");
    h.stand.fault(probed, { kind: "reset", times: 6 });
    h.stand.requestLog.length = 0;
    const again = await h.run({ selection: only(s) });
    // The first probe dropped the connection and answered nothing; remembering that as "not
    // absent" would fail the key. It asked again, and the second answer (403) accepted it.
    expect(again).toMatchObject({ outcome: "complete", absentFillKeys: 5 });
    // the fetcher itself retries a dropped connection, so it takes several resets to make it
    // give up; what matters is that the key was asked about again after that
    expect(h.stand.requests(probed, "GET").length).toBeGreaterThan(6);
  });
});

describe.skipIf(!ready)("the first-shard probe, with an answer that says nothing", () => {
  for (const status of [503, 429]) {
    test(`a probe answered ${status} is not remembered as "not absent": a later ask gets the real answer`, async () => {
      const s = S.constantOnes;
      const first = await h.run({ selection: only(s) });
      const recordsPath = join(first.versionDir, storeRecordsPath(s.zarr));
      const records = JSON.parse(readFileSync(recordsPath, "utf8"));
      records.objects = records.objects.filter(
        (o: { key: string }) => o.key !== "eeg_250hz/0/c/0/1",
      );
      chmodSync(recordsPath, 0o644);
      writeFileSync(recordsPath, JSON.stringify(records));
      const probed = key(s.zarr, "eeg_250hz/0/c/0/0");
      h.stand.fault(probed, { kind: "status", status, times: 1 });
      h.stand.requestLog.length = 0;
      const again = await h.run({ selection: only(s) });
      expect(again).toMatchObject({ outcome: "complete", absentFillKeys: 5 });
      expect(h.stand.requests(probed, "GET").map((q) => q.status)).toContain(status);
      expect(h.stand.requests(probed, "GET").at(-1)?.status).toBe(403);
    });
  }
});

describe.skipIf(!ready)("index changed meanwhile", () => {
  test("a 403 on a key a heuristic would accept, with index.json changed since, is inconsistent", async () => {
    const zarr = S.zeroDuration.zarr;
    const first = h.chunkKeys(zarr).find((k) => k.startsWith("eeg_250hz/0/c/")) as string;
    const gate = new Gate();
    h.stand.fault(key(zarr, first), { kind: "hold", afterBytes: 0, gate, times: 1 });
    const pending = h.run({ selection: only(S.zeroDuration), jobs: 1 });
    await gate.reached;
    const index = JSON.parse(new TextDecoder().decode(h.stand.files.get(`${ID}/zarr/index.json`)));
    h.stand.put(
      `${ID}/zarr/index.json`,
      new TextEncoder().encode(JSON.stringify({ ...index, updated_utc: "2026-12-11T11:00:00Z" })),
      { lastModified: Date.parse("2026-12-11T12:00:00Z") },
    );
    gate.release();
    const r = await pending;
    expect(r.inconsistentStores).toEqual([zarr]);
    expect(r.absentFillKeys).toBe(0);
    expect(r.outcome).toBe("partial");
    expect(h.manifestOf(r.versionDir).stores[0]).toMatchObject({
      state: "inconsistent",
      level0_complete: false,
    });
    expect(absentRecords(r.versionDir, zarr)).toEqual([]);
  });
});

test.skipIf(!ready)("the version folder of every scenario holds no temporary file", async () => {
  const r = await h.run({ selection: only(S.zeroDuration) });
  expect(h.tmpLeft(r.versionDir)).toEqual([]);
  expect(readdirSync(onlyVersionDir(h.root))).toContain("index.json");
});
