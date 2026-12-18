/**
 * The Zarr downloader's plan (epic #20, phase 3.1): which objects a selection asks for. Real
 * zarr-python stores are read from disk; nothing is fetched.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ZarrKeyDerivationError, deriveStoreKeys } from "../shared/contract/zarr-download";
import type { ZarrIndex } from "../shared/contract/zarr-index";
import {
  ZarrSelectionError,
  hasConstantScales,
  isReservedStorePath,
  planStore,
  resolveSelection,
} from "../src/lib/zarr-download/plan";
import { publishDataset } from "./helpers/zarr-dataset-standin";
import { ID, STORES, createHarness, ready } from "./helpers/zarr-download-harness";

const h = createHarness();
const [A] = STORES.map((s) => s.zarr) as [string];

const docOnDisk = (key: string): unknown => JSON.parse(readFileSync(join(h.src, key), "utf8"));
const store = { zarr: A, path: STORES[0]?.path as string };
const plan = (level0Only: boolean, metadataOnly = false) =>
  planStore(store, async (key) => docOnDisk(key), { level0Only, metadataOnly });

describe.skipIf(!ready)("planStore", () => {
  test("the full plan is exactly the keys the contract derives", async () => {
    const p = await plan(false);
    const derived = deriveStoreKeys(A, docOnDisk);
    expect(p.meta.map((o) => o.fullKey).sort()).toEqual([...derived.metadata].sort());
    expect(p.chunks.map((o) => o.fullKey).sort()).toEqual([...derived.chunks].sort());
    expect(p.chunks.length).toBeGreaterThan(0);
    expect(p.unboundedArrays).toEqual([]);
  });

  test("level 0 only drops every view object, and level 0 comes before views", async () => {
    const full = await plan(false);
    const only = await plan(true);
    expect([...only.meta, ...only.chunks].some((o) => o.key.includes("/view"))).toBe(false);
    expect(only.chunks.every((o) => o.kind === "level0")).toBe(true);
    expect(only.chunks.length).toBeLessThan(full.chunks.length);
    const kinds = full.chunks.map((o) => o.kind);
    expect(kinds.lastIndexOf("level0")).toBeLessThan(kinds.indexOf("view"));
    // the kinds that decide what a failure takes away
    expect(full.meta.filter((o) => o.kind === "metaView").length).toBeGreaterThan(0);
    expect(full.meta.find((o) => o.key === "zarr.json")?.kind).toBe("meta0");
  });

  test("metadata only plans no chunk", async () => {
    const p = await plan(false, true);
    expect(p.chunks).toEqual([]);
    expect(p.meta.length).toBeGreaterThan(1);
  });

  test("an array that names its chunk digests is asked only for those chunks", async () => {
    const full = await plan(false);
    const first = full.chunks.find((o) => o.kind === "level0") as { key: string; fullKey: string };
    const arrayPath = first.fullKey.slice(0, first.fullKey.indexOf("/c/"));
    const rel = first.fullKey.slice(arrayPath.length + 1);
    const digest = `md5:${"ab".repeat(16)}`;
    const patched = (key: string): unknown => {
      const doc = docOnDisk(key) as { attributes?: Record<string, unknown> };
      if (key !== `${arrayPath}/zarr.json`) return doc;
      return { ...doc, attributes: { ...doc.attributes, chunk_digests: { [rel]: digest } } };
    };
    const p = await planStore(store, async (k) => patched(k), {
      level0Only: true,
      metadataOnly: false,
    });
    const same = p.chunks.filter((o) => o.fullKey.startsWith(`${arrayPath}/`));
    expect(same.map((o) => o.fullKey)).toEqual([first.fullKey]);
    expect(same[0]?.producerDigest).toBe(digest);
  });

  test("a digest for a chunk the layout does not derive stops the plan", async () => {
    const full = await plan(false);
    const first = full.chunks.find((o) => o.kind === "level0") as { fullKey: string };
    const arrayPath = first.fullKey.slice(0, first.fullKey.indexOf("/c/"));
    const patched = (key: string): unknown => {
      const doc = docOnDisk(key) as { attributes?: Record<string, unknown> };
      if (key !== `${arrayPath}/zarr.json`) return doc;
      return { ...doc, attributes: { chunk_digests: { "c/99/99": "md5:x" } } };
    };
    await expect(
      planStore(store, async (k) => patched(k), { level0Only: true, metadataOnly: false }),
    ).rejects.toBeInstanceOf(ZarrKeyDerivationError);
  });
});

describe.skipIf(!ready)("events and the absent-fill rules in the plan", () => {
  const level0Doc = `${A}/eeg_250hz/0/zarr.json`;
  const patched = (change: (doc: { attributes: Record<string, unknown> }) => void) => {
    return async (key: string): Promise<unknown> => {
      const doc = docOnDisk(key) as { attributes: Record<string, unknown> };
      if (key === level0Doc) change(doc);
      return doc;
    };
  };
  const planWith = (getDoc: (key: string) => Promise<unknown>) =>
    planStore(store, getDoc, { level0Only: false, metadataOnly: false });

  test("events objects gate both flags: metadata as meta0, chunks as level0 in their own stratum", async () => {
    const p = await plan(false);
    const events = [...p.meta, ...p.chunks].filter((o) => o.key.startsWith("events/"));
    expect(events.map((o) => o.key).sort()).toEqual(
      [
        "events/zarr.json",
        "events/onset/zarr.json",
        "events/duration/zarr.json",
        "events/code/zarr.json",
        "events/onset/c/0",
        "events/duration/c/0",
        "events/code/c/0",
      ].sort(),
    );
    expect(events.filter((o) => o.key.endsWith("zarr.json")).every((o) => o.kind === "meta0")).toBe(
      true,
    );
    const chunks = events.filter((o) => o.key.includes("/c/"));
    expect(chunks.every((o) => o.kind === "level0" && o.stratum === "events")).toBe(true);
    expect(chunks.every((o) => o.bound !== null && o.absent?.rule === "events")).toBe(true);
    // --level0-only keeps events, metadata-only keeps their documents
    expect((await plan(true)).chunks.filter((o) => o.stratum === "events")).toHaveLength(3);
    expect((await plan(false, true)).meta.some((o) => o.key === "events/code/zarr.json")).toBe(
      true,
    );
  });

  test("a level-0 array with scale 0 or 1 on every channel gives its group's chunks the constant-group rule", async () => {
    for (const scale of [
      [1, 1, 1, 1],
      [0, 0, 0, 0],
      [0, 1, 0, 1],
    ]) {
      const p = await planWith(
        patched((d) => {
          d.attributes.scale = scale;
        }),
      );
      const group = p.chunks.filter((o) => o.key.startsWith("eeg_250hz/"));
      expect(group.length).toBeGreaterThan(3);
      for (const o of group) {
        expect(o.absent).toEqual({ rule: "constant-group", firstShard: `${A}/eeg_250hz/0/c/0/0` });
      }
    }
  });

  test("no rule for varying, missing or partly varying scales", async () => {
    for (const scale of [[1, 1, 1, 0.5], undefined, [], "1", [true]]) {
      const p = await planWith(
        patched((d) => {
          d.attributes.scale = scale;
        }),
      );
      const group = p.chunks.filter((o) => o.key.startsWith("eeg_250hz/"));
      expect(group.some((o) => o.absent !== undefined)).toBe(false);
    }
    expect([[1], [0], [0, 1]].map((s) => hasConstantScales({ attributes: { scale: s } }))).toEqual([
      true,
      true,
      true,
    ]);
    expect(hasConstantScales(null)).toBe(false);
  });

  test("an array that carries digests gets no rule, and neither does its group's other arrays when level 0 has them", async () => {
    const level0Key = (await plan(false)).chunks.find((o) => o.key.startsWith("eeg_250hz/0/c/"));
    const rel = (level0Key as { key: string }).key.slice("eeg_250hz/0/".length);
    const p = await planWith(
      patched((d) => {
        d.attributes.scale = [1, 1, 1, 1];
        d.attributes.chunk_digests = { [rel]: `md5:${"a".repeat(32)}` };
      }),
    );
    expect(p.chunks.filter((o) => o.key.startsWith("eeg_250hz/")).some((o) => o.absent)).toBe(
      false,
    );
    // only the named key is planned for level 0
    expect(p.chunks.filter((o) => o.key.startsWith("eeg_250hz/0/")).map((o) => o.key)).toEqual([
      `eeg_250hz/0/${rel}`,
    ]);
    // events arrays without digests keep theirs
    expect(p.chunks.filter((o) => o.stratum === "events").every((o) => o.absent)).toBe(true);
  });

  test("an events array with digests gets no events rule", async () => {
    const getDoc = async (key: string): Promise<unknown> => {
      const doc = docOnDisk(key) as { attributes: Record<string, unknown> };
      if (key === `${A}/events/duration/zarr.json`)
        doc.attributes = { ...doc.attributes, chunk_digests: { "c/0": `md5:${"b".repeat(32)}` } };
      return doc;
    };
    const p = await planWith(getDoc);
    const dur = p.chunks.find((o) => o.key === "events/duration/c/0");
    expect(dur?.absent).toBeUndefined();
    expect(dur?.producerDigest).toBeDefined();
    expect(p.chunks.find((o) => o.key === "events/onset/c/0")?.absent).toEqual({ rule: "events" });
  });
});

describe.skipIf(!ready)("resolveSelection", () => {
  const index = (over: { failures?: unknown[]; pending?: unknown[] } = {}): ZarrIndex =>
    publishDataset(h.stand, {
      id: ID,
      dir: h.src,
      stores: STORES,
      events: false,
      ...over,
    } as never) as unknown as ZarrIndex;

  test("no filter selects every store", () => {
    const r = resolveSelection(index(), { filters: {} });
    expect(r.stores.map((s) => s.zarr).sort()).toEqual(STORES.map((s) => s.zarr).sort());
    expect(r.missing).toEqual([]);
  });

  test("a subject filter selects its stores; one that matches nothing is an error", () => {
    expect(resolveSelection(index(), { filters: { subjects: "02" } }).stores).toHaveLength(1);
    expect(() => resolveSelection(index(), { filters: { subjects: "99" } })).toThrow(
      ZarrSelectionError,
    );
  });

  test("a named store the index does not list is an error", () => {
    expect(() =>
      resolveSelection(index(), { filters: {}, stores: ["sub-09/eeg/sub-09_task-a_eeg.zarr"] }),
    ).toThrow(/does not list/);
    expect(resolveSelection(index(), { filters: {}, stores: [A] }).stores).toHaveLength(1);
  });

  test("recordings under failures and pending are reported as missing", () => {
    const idx = index({
      failures: [
        {
          path: "sub-07/eeg/sub-07_task-a_eeg.edf",
          reason: "unreadable",
          source_tree: "raw",
          derived: false,
        },
      ],
    });
    const r = resolveSelection(idx, { filters: { subjects: "07" } });
    expect(r.stores).toEqual([]);
    expect(r.missing).toMatchObject([
      { source: "failures", path: expect.stringContaining("sub-07") },
    ]);
  });

  test("names the downloader keeps for itself are refused", () => {
    for (const z of [".nemar/x.zarr", "index.json", "events.parquet"])
      expect(isReservedStorePath(z)).toBe(true);
    expect(isReservedStorePath(A)).toBe(false);
    const idx = index();
    idx.stores = [{ ...idx.stores[0], zarr: ".nemar/x.zarr" } as never];
    expect(() => resolveSelection(idx, { filters: {} })).toThrow(/reserved/);
  });
});
