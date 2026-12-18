/**
 * Key derivation, version id and manifest schemas of the Zarr download contract
 * (`shared/contract/zarr-download.ts`), checked against three real public stores
 * captured by `scripts/zarr/capture_download_fixture.ts`: every derived key must equal the
 * key list that answered HTTP 200 on the serving bucket, exactly.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  CHUNK_DIGESTS_ATTRIBUTE,
  MAX_CHUNK_KEYS_PER_ARRAY,
  ZarrDownloadContractError,
  ZarrKeyDerivationError,
  ZarrManifestVersionError,
  arrayKeysFromGroup,
  chunkDigestsFromArray,
  chunkKeysForArray,
  deriveStoreKeys,
  groupKeysFromStoreRoot,
  maxStoredBytesForArray,
  maxStoredBytesPerChunk,
  parseDownloadManifest,
  parseStoreRecords,
  storeMetadataKeys,
  storeRecordsPath,
  zarrVersionId,
} from "../shared/contract/zarr-download.js";
import { parseZarrIndex } from "../shared/contract/zarr-index.js";
import v3Fixture from "./fixtures/zarr-index-v3.json";

const ROOT = join(import.meta.dir, "fixtures", "zarr-download");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

/** Run the shared walk over the committed documents of one store. */
function deriveAll(dir: string, zarr: string): string[] {
  const { metadata, chunks } = deriveStoreKeys(zarr, (key) => {
    const path = join(dir, key.slice(zarr.length + 1));
    return existsSync(path) ? readJson(path) : undefined;
  });
  return [...metadata, ...chunks].map((k) => k.slice(zarr.length + 1)).sort();
}

const fixtures = readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory());

describe("key derivation against real stores", () => {
  test("three stores are committed", () => {
    expect(fixtures.map((f) => f.name.split("-")[0]).sort()).toEqual([
      "nm000329",
      "on003392",
      "on004395",
    ]);
  });

  for (const f of fixtures) {
    test(`${f.name}: derived keys equal the keys that answered 200`, () => {
      const dir = join(ROOT, f.name);
      const { zarr } = readJson(join(dir, "store.json"));
      const captured = readJson(join(dir, "keys.json")) as {
        key: string;
        size: number;
        etag: string;
      }[];
      // Keys the converter never wrote (an all-fill chunk) answer 403: derived, not captured.
      const absentFile = join(dir, "absent.json");
      const absent = new Set<string>(existsSync(absentFile) ? readJson(absentFile) : []);
      expect(deriveAll(dir, zarr).filter((k) => !absent.has(k))).toEqual(
        captured.map((c) => c.key).sort(),
      );
      for (const c of captured) {
        expect(c.size).toBeGreaterThan(0);
        expect(c.etag).not.toBe("");
      }
    });
  }

  test("a sharded level-0 array uses the outer shard shape (nm000329: 2 shards)", () => {
    const doc = readJson(join(ROOT, "nm000329-calibration", "eeg_250hz", "0", "zarr.json"));
    expect(chunkKeysForArray("s.zarr/eeg_250hz/0", doc)).toEqual([
      "s.zarr/eeg_250hz/0/c/0/0",
      "s.zarr/eeg_250hz/0/c/0/1",
    ]);
  });

  test("a view level is three-dimensional", () => {
    const doc = readJson(join(ROOT, "nm000329-calibration", "eeg_250hz", "view", "1", "zarr.json"));
    const keys = chunkKeysForArray("a", doc);
    expect(keys[0]).toBe("a/c/0/0/0");
    expect(keys.every((k) => k.split("/").length === 5)).toBe(true);
  });
});

describe("refusals", () => {
  const level0 = readJson(join(ROOT, "nm000329-calibration", "eeg_250hz", "0", "zarr.json"));

  test("a chunk key encoding other than default with separator / is refused", () => {
    expect(() => chunkKeysForArray("a", { ...level0, chunk_key_encoding: { name: "v2" } })).toThrow(
      ZarrKeyDerivationError,
    );
    expect(() =>
      chunkKeysForArray("a", {
        ...level0,
        chunk_key_encoding: { name: "default", configuration: { separator: "." } },
      }),
    ).toThrow(ZarrKeyDerivationError);
  });

  test("a non-regular chunk grid is refused", () => {
    expect(() =>
      chunkKeysForArray("a", { ...level0, chunk_grid: { name: "rectilinear" } }),
    ).toThrow(ZarrKeyDerivationError);
  });

  test("a store root without channel_groups is refused", () => {
    expect(() => groupKeysFromStoreRoot("s.zarr", { attributes: {} })).toThrow(
      ZarrKeyDerivationError,
    );
  });

  test("a store path or group name that could leave the version directory is refused", () => {
    const root = readJson(join(ROOT, "nm000329-calibration", "zarr.json")) as {
      attributes: Record<string, unknown>;
    };
    for (const bad of ["../x.zarr", "/abs/x.zarr", "a//b.zarr", "a/./b.zarr", "a\\b.zarr"]) {
      expect(() => storeMetadataKeys(bad)).toThrow(ZarrKeyDerivationError);
      expect(() => storeRecordsPath(bad)).toThrow(ZarrKeyDerivationError);
    }
    for (const bad of ["..", "a/b", ""]) {
      expect(() =>
        groupKeysFromStoreRoot("s.zarr", {
          ...root,
          attributes: { ...root.attributes, channel_groups: [bad] },
        }),
      ).toThrow(ZarrKeyDerivationError);
      expect(() => arrayKeysFromGroup("s.zarr", bad, { attributes: { view_levels: [1] } })).toThrow(
        ZarrKeyDerivationError,
      );
    }
  });

  test("a group without view_levels is refused", () => {
    expect(() => arrayKeysFromGroup("s.zarr", "g", { attributes: {} })).toThrow(
      ZarrKeyDerivationError,
    );
  });
});

describe("derivation branches", () => {
  const dir = join(ROOT, "nm000329-calibration");
  const level0 = readJson(join(dir, "eeg_250hz", "0", "zarr.json"));
  const root = readJson(join(dir, "zarr.json"));
  const group = readJson(join(dir, "eeg_250hz", "zarr.json"));
  const withChunks = (shape: unknown, chunk: unknown) => ({
    ...level0,
    shape,
    chunk_grid: { name: "regular", configuration: { chunk_shape: chunk } },
  });

  test("a scalar array is a single chunk at <path>/c", () => {
    expect(chunkKeysForArray("a", withChunks([], []))).toEqual(["a/c"]);
  });
  test("a zero-size dimension has no chunks", () => {
    expect(chunkKeysForArray("a", withChunks([0, 10], [1, 5]))).toEqual([]);
  });
  test("a chunk_shape of the wrong length, zero or non-integer is refused", () => {
    for (const chunk of [[63], [63, 0], [63, 1.5], [63, "x"], undefined]) {
      expect(() => chunkKeysForArray("a", withChunks([63, 100], chunk))).toThrow(
        ZarrKeyDerivationError,
      );
    }
  });
  test("an absent chunk_key_encoding is refused", () => {
    const { chunk_key_encoding: _drop, ...rest } = level0;
    expect(() => chunkKeysForArray("a", rest)).toThrow(ZarrKeyDerivationError);
  });
  test("view_levels of 0, 1.5 or a string is refused", () => {
    for (const bad of [[0], [1.5], ["1"], [1, 2, -1]]) {
      expect(() =>
        arrayKeysFromGroup("s.zarr", "g", {
          ...group,
          attributes: { ...group.attributes, view_levels: bad },
        }),
      ).toThrow(ZarrKeyDerivationError);
    }
  });
  test("channel_groups that is not a list of strings is refused", () => {
    for (const bad of ["eeg_250hz", { a: 1 }, [1], [null], undefined]) {
      expect(() =>
        groupKeysFromStoreRoot("s.zarr", {
          ...root,
          attributes: { ...root.attributes, channel_groups: bad },
        }),
      ).toThrow(ZarrKeyDerivationError);
    }
  });
  test("a document that is not an object is refused", () => {
    expect(() => groupKeysFromStoreRoot("s.zarr", 5)).toThrow(ZarrKeyDerivationError);
  });
  test("an array with more than the limit of chunks is refused before allocation", () => {
    const side = Math.ceil(Math.sqrt(MAX_CHUNK_KEYS_PER_ARRAY)) + 1;
    expect(() => chunkKeysForArray("a", withChunks([side, side], [1, 1]))).toThrow(
      ZarrKeyDerivationError,
    );
    // Absurdly large shape: still a refusal, not an out-of-memory.
    expect(() => chunkKeysForArray("a", withChunks([1e9, 1e9, 1e9], [1, 1, 1]))).toThrow(
      ZarrKeyDerivationError,
    );
  });
  test("deriveStoreKeys refuses a level whose document is not array metadata", () => {
    const dir = join(ROOT, "nm000329-calibration");
    const store = readJson(join(dir, "store.json")) as { zarr: string };
    const level0 = `${store.zarr}/eeg_250hz/0/zarr.json`;
    expect(() =>
      deriveStoreKeys(store.zarr, (key) => {
        const doc = readJson(join(dir, key.slice(store.zarr.length + 1)));
        return key === level0 ? { ...(doc as object), node_type: "group" } : doc;
      }),
    ).toThrow(ZarrKeyDerivationError);
  });

  test("deriveStoreKeys names a document that was not fetched", () => {
    expect(() => deriveStoreKeys("s.zarr", () => undefined)).toThrow(/was not fetched/);
  });
  test("every refusal is a ZarrDownloadContractError", () => {
    expect(new ZarrKeyDerivationError("x")).toBeInstanceOf(ZarrDownloadContractError);
    expect(new ZarrManifestVersionError("x")).toBeInstanceOf(ZarrDownloadContractError);
    expect(() => zarrVersionId({ updated_utc: "x", source_commit: "y" })).toThrow(
      ZarrDownloadContractError,
    );
  });
});

describe("chunk digests (provisional, #3020)", () => {
  const level0 = readJson(join(ROOT, "nm000329-calibration", "eeg_250hz", "0", "zarr.json"));
  test("absent on today's stores", () => {
    expect(chunkDigestsFromArray(level0)).toBeNull();
  });
  test("read from the attribute when present", () => {
    const digests = { "c/0/0": "d41d8cd98f00b204e9800998ecf8427e" };
    const doc = {
      ...level0,
      attributes: { ...level0.attributes, [CHUNK_DIGESTS_ATTRIBUTE]: digests },
    };
    expect(chunkDigestsFromArray(doc)).toEqual(digests);
  });
  test("present but malformed throws", () => {
    for (const bad of [["x"], { a: 1 }, "abc", null]) {
      const doc = {
        ...level0,
        attributes: { ...level0.attributes, [CHUNK_DIGESTS_ATTRIBUTE]: bad },
      };
      expect(() => chunkDigestsFromArray(doc)).toThrow(ZarrKeyDerivationError);
    }
  });
  test("an unparseable array document throws", () => {
    expect(() => chunkDigestsFromArray({ node_type: "group" })).toThrow(ZarrKeyDerivationError);
  });
});

describe("version id", () => {
  test("committed v3 index", () => {
    expect(zarrVersionId(parseZarrIndex(v3Fixture))).toBe("2026-09-02T000000Z-aaaaaaaaaaaa");
  });
  test("on004395 index from the plan's example", () => {
    expect(
      zarrVersionId({
        updated_utc: "2026-11-30T06:51:13Z",
        source_commit: "fa8340e0760e5969237e5731f6283461843234f0",
      }),
    ).toBe("2026-11-30T065113Z-fa8340e0760e");
  });
  test("malformed input throws", () => {
    const good = "fa8340e0760e5969237e5731f6283461843234f0";
    expect(() => zarrVersionId({ updated_utc: "yesterday", source_commit: good })).toThrow();
    expect(() =>
      zarrVersionId({ updated_utc: "2026-11-30T06:51:13Z", source_commit: "fa83" }),
    ).toThrow();
    expect(() => zarrVersionId({ updated_utc: "../../x", source_commit: good })).toThrow();
  });
});

describe("manifest", () => {
  const manifest = {
    format: "nemar-zarr-download",
    format_version: 1,
    dataset_id: "nm000329",
    version_id: "2026-11-30T065113Z-fa8340e0760e",
    updated_utc: "2026-11-30T06:51:13Z",
    source_commit: "fa8340e0760e5969237e5731f6283461843234f0",
    selection: {
      filters: { subject: "sub-1" },
      stores: ["a.zarr"],
      level0_only: false,
      links: ["sub-1/"],
    },
    status: "partial",
    stores: [{ zarr: "a.zarr", object_count: 59, bytes: 1234, state: "inconsistent" }],
  };
  const keys = readJson(join(ROOT, "nm000329-calibration", "keys.json")) as {
    key: string;
    size: number;
    etag: string;
  }[];
  const records = {
    format: "nemar-zarr-download-store",
    format_version: 1,
    zarr: "a.zarr",
    objects: keys.map((k) => ({
      key: k.key,
      size: k.size,
      digest: k.etag,
      algorithm: "md5-etag",
      mtime: "2026-11-30T06:51:13Z",
    })),
  };
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  test("round-trips through JSON", () => {
    expect(parseDownloadManifest(clone(manifest))).toEqual(manifest);
    expect(parseStoreRecords(clone(records)).objects).toHaveLength(keys.length);
  });

  test("an object key that could leave the store is refused", () => {
    for (const bad of ["../x", "/abs", "g/../../x", "g//c"]) {
      const r = clone(records);
      (r.objects[0] as { key: string }).key = bad;
      expect(() => parseStoreRecords(r)).toThrow(ZarrDownloadContractError);
    }
  });

  test("links is optional", () => {
    const { links: _l, ...selection } = manifest.selection;
    expect(parseDownloadManifest({ ...manifest, selection }).selection.links).toBeUndefined();
  });

  test("the phase 3 additions are optional and round-trip", () => {
    const full = {
      ...manifest,
      superseded_by: "2026-12-01T000000Z-aaaaaaaaaaaa",
      selection: { ...manifest.selection, metadata_only: true },
      stores: [{ ...manifest.stores[0], level0_complete: true }],
    };
    expect(parseDownloadManifest(clone(full))).toEqual(full);
    expect(parseDownloadManifest(clone(manifest)).superseded_by).toBeUndefined();
    expect(parseDownloadManifest(clone(manifest)).stores[0]?.level0_complete).toBeUndefined();
    expect(() => parseDownloadManifest({ ...manifest, superseded_by: "newer" })).toThrow(
      ZarrDownloadContractError,
    );
    const withEtag = clone(records);
    Object.assign(withEtag.objects[0] as object, {
      etag: "d41d8cd98f00b204e9800998ecf8427e",
      last_modified: "Mon, 30 Nov 2026 06:51:13 GMT",
    });
    expect(parseStoreRecords(withEtag).objects[0]).toMatchObject({
      etag: "d41d8cd98f00b204e9800998ecf8427e",
      last_modified: "Mon, 30 Nov 2026 06:51:13 GMT",
    });
    expect(parseStoreRecords(clone(records)).objects[0]?.etag).toBeUndefined();
  });

  test("read tolerates a newer writer's field", () => {
    expect(parseDownloadManifest({ ...manifest, future: 1 })).toMatchObject({ future: 1 });
  });

  test("a newer format_version is refused with an upgrade message, before the rest is parsed", () => {
    for (const parse of [parseDownloadManifest, parseStoreRecords]) {
      const doc = parse === parseDownloadManifest ? manifest : records;
      // A value this version's enums do not know, as a newer writer would add.
      const newer = { ...doc, format_version: 2, status: "paused", algorithm: "blake3" };
      expect(() => parse(newer)).toThrow(ZarrManifestVersionError);
      expect(() => parse(newer)).toThrow(
        /written by a newer nemar \(format_version 2\); upgrade nemar/,
      );
    }
  });

  test("a wrong format or a missing version is refused", () => {
    expect(() => parseDownloadManifest({ ...manifest, format: "other" })).toThrow(
      ZarrDownloadContractError,
    );
    expect(() => parseDownloadManifest(records)).toThrow(ZarrDownloadContractError);
    expect(() => parseStoreRecords({ ...records, format: "nemar-zarr-download" })).toThrow(
      ZarrDownloadContractError,
    );
    const { format_version: _v, ...noVersion } = manifest;
    expect(() => parseDownloadManifest(noVersion)).toThrow(ZarrDownloadContractError);
    expect(() => parseDownloadManifest(null)).toThrow(ZarrDownloadContractError);
  });

  test("a bad algorithm or status is rejected", () => {
    const bad = { ...records, objects: [{ ...records.objects[0], algorithm: "crc32" }] };
    expect(() => parseStoreRecords(bad)).toThrow(ZarrDownloadContractError);
    expect(() => parseDownloadManifest({ ...manifest, status: "done" })).toThrow(
      ZarrDownloadContractError,
    );
  });

  test("a store path that could leave the version directory is refused everywhere", () => {
    for (const bad of ["../x.zarr", "/abs/x.zarr", "a/../b.zarr", "a\\b.zarr", "x"]) {
      expect(() =>
        parseDownloadManifest({ ...manifest, selection: { ...manifest.selection, stores: [bad] } }),
      ).toThrow(ZarrDownloadContractError);
      expect(() =>
        parseDownloadManifest({ ...manifest, stores: [{ ...manifest.stores[0], zarr: bad }] }),
      ).toThrow(ZarrDownloadContractError);
      expect(() => parseStoreRecords({ ...records, zarr: bad })).toThrow(ZarrDownloadContractError);
    }
  });

  test("a version_id or timestamp of the wrong shape is refused", () => {
    for (const version_id of ["../../x", "2026-11-30T06:51:13Z-fa8340e0760e", "latest"]) {
      expect(() => parseDownloadManifest({ ...manifest, version_id })).toThrow(
        ZarrDownloadContractError,
      );
    }
    expect(() => parseDownloadManifest({ ...manifest, updated_utc: "yesterday" })).toThrow(
      ZarrDownloadContractError,
    );
    expect(() =>
      parseDownloadManifest({
        ...manifest,
        stores: [{ ...manifest.stores[0], updated_utc: "yesterday" }],
      }),
    ).toThrow(ZarrDownloadContractError);
  });

  test("store records live beside the manifest under .nemar/stores", () => {
    expect(storeRecordsPath("sub-1/eeg/x.zarr")).toBe(".nemar/stores/sub-1/eeg/x.zarr.json");
  });
});

describe("the events group", () => {
  const dir = join(ROOT, "nm000329-calibration");
  const { zarr } = readJson(join(dir, "store.json")) as { zarr: string };
  const doc = (key: string) => readJson(join(dir, key.slice(zarr.length + 1)));
  const eventsKey = `${zarr}/events/zarr.json`;

  test("n_events positive: the group and its three arrays are derived, with their chunks", () => {
    const { metadata, chunks } = deriveStoreKeys(zarr, doc);
    for (const n of ["onset", "duration", "code"]) {
      expect(metadata).toContain(`${zarr}/events/${n}/zarr.json`);
      expect(chunks).toContain(`${zarr}/events/${n}/c/0`);
    }
    expect(metadata).toContain(eventsKey);
  });

  test("n_events 0: the group is derived and no array, no chunk", () => {
    const { metadata, chunks } = deriveStoreKeys(zarr, (key) =>
      key === eventsKey ? { ...doc(key), attributes: { n_events: 0, label_map: {} } } : doc(key),
    );
    expect(metadata).toContain(eventsKey);
    expect(metadata.some((k) => k.includes("/events/") && k !== eventsKey)).toBe(false);
    expect(chunks.some((k) => k.includes("/events/"))).toBe(false);
  });

  test("n_events missing or not a non-negative integer is invalid metadata, never 0", () => {
    for (const attributes of [
      {},
      { n_events: "3" },
      { n_events: -1 },
      { n_events: 1.5 },
      { n_events: null },
    ]) {
      expect(() =>
        deriveStoreKeys(zarr, (key) =>
          key === eventsKey ? { ...doc(key), attributes } : doc(key),
        ),
      ).toThrow(ZarrKeyDerivationError);
    }
  });

  test("an events array whose document is not array metadata is refused", () => {
    expect(() =>
      deriveStoreKeys(zarr, (key) =>
        key === `${zarr}/events/onset/zarr.json` ? { ...doc(key), node_type: "group" } : doc(key),
      ),
    ).toThrow(ZarrKeyDerivationError);
  });
});

describe("maxStoredBytesPerChunk of bytes + zstd (the events arrays)", () => {
  const doc = (n: number, dtype: string) => ({
    zarr_format: 3,
    node_type: "array",
    shape: [n],
    data_type: dtype,
    chunk_grid: { name: "regular", configuration: { chunk_shape: [n] } },
    chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
    fill_value: 0,
    codecs: [{ name: "bytes", configuration: { endian: "little" } }, { name: "zstd" }],
  });
  test("raw bytes plus ceil(raw/255) plus 64, per chunk and per array", () => {
    expect(maxStoredBytesPerChunk(doc(1, "float64"))).toBe(8 + 1 + 64);
    expect(maxStoredBytesPerChunk(doc(1000, "int32"))).toBe(4000 + 16 + 64);
    expect(maxStoredBytesForArray(doc(1000, "int32"))).toBe(4000 + 16 + 64);
  });
  test("another codec after bytes is still unknown", () => {
    const other = { ...doc(10, "int32"), codecs: [{ name: "bytes" }, { name: "gzip" }] };
    expect(maxStoredBytesPerChunk(other)).toBeNull();
  });
});
