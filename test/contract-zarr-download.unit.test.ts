/**
 * Key derivation, version id and manifest schemas of the Zarr download contract
 * (`shared/contract/zarr-download.ts`), checked against three real public stores
 * captured by `scripts/zarr/capture_download_fixture.ts`: every derived key must equal the
 * key list that answered HTTP 200 on the serving bucket, exactly.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  CHUNK_DIGESTS_ATTRIBUTE,
  ZarrKeyDerivationError,
  arrayKeysFromGroup,
  chunkDigestsFromArray,
  chunkKeysForArray,
  downloadManifestSchema,
  groupKeysFromStoreRoot,
  storeMetadataKeys,
  storeRecordsPath,
  storeRecordsSchema,
  zarrVersionId,
} from "../shared/contract/zarr-download.js";
import { parseZarrIndex } from "../shared/contract/zarr-index.js";
import v3Fixture from "./fixtures/zarr-index-v3.json";

const ROOT = join(import.meta.dir, "fixtures", "zarr-download");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

/** Run the whole derivation chain the way a downloader would, from the committed documents. */
function deriveAll(dir: string, zarr: string): string[] {
  const doc = (rel: string) => readJson(join(dir, rel));
  const keys = [...storeMetadataKeys(zarr)];
  const arrays: string[] = [];
  for (const groupKey of groupKeysFromStoreRoot(zarr, doc("zarr.json"))) {
    keys.push(groupKey);
    const group = groupKey.slice(zarr.length + 1, -"/zarr.json".length);
    for (const key of arrayKeysFromGroup(zarr, group, doc(`${group}/zarr.json`))) {
      keys.push(key);
      const rel = key.slice(zarr.length + 1);
      if (doc(rel).node_type === "array") arrays.push(key.slice(0, -"/zarr.json".length));
    }
  }
  const chunks = arrays.flatMap((path) =>
    chunkKeysForArray(path, doc(`${path.slice(zarr.length + 1)}/zarr.json`)),
  );
  return [...keys, ...chunks].map((k) => k.slice(zarr.length + 1)).sort();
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
      expect(deriveAll(dir, zarr)).toEqual(captured.map((c) => c.key).sort());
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
      links: true,
    },
    status: "partial",
    stores: [{ zarr: "a.zarr", object_count: 59, bytes: 1234, state: "complete" }],
  };
  const keys = readJson(join(ROOT, "nm000329-calibration", "keys.json")) as {
    key: string;
    size: number;
    etag: string;
  }[];
  const records = {
    zarr: "a.zarr",
    objects: keys.map((k) => ({
      key: k.key,
      size: k.size,
      digest: k.etag,
      algorithm: "md5-etag",
      mtime: "2026-11-30T06:51:13Z",
    })),
  };

  test("round-trips through JSON through the read schemas", () => {
    const m = JSON.parse(JSON.stringify(manifest));
    expect(downloadManifestSchema.parse(m)).toEqual(manifest);
    const r = JSON.parse(JSON.stringify(records));
    expect(storeRecordsSchema.parse(r).objects).toHaveLength(keys.length);
  });

  test("read tolerates a newer writer's field", () => {
    const extra = { ...manifest, future: 1 };
    expect(downloadManifestSchema.parse(extra)).toMatchObject({ future: 1 });
  });

  test("a bad algorithm is rejected", () => {
    const bad = { ...records, objects: [{ ...records.objects[0], algorithm: "crc32" }] };
    expect(() => storeRecordsSchema.parse(bad)).toThrow();
  });

  test("a bad status is rejected", () => {
    expect(() => downloadManifestSchema.parse({ ...manifest, status: "done" })).toThrow();
  });

  test("store records live beside the manifest under .nemar/stores", () => {
    expect(storeRecordsPath("sub-1/eeg/x.zarr")).toBe(".nemar/stores/sub-1/eeg/x.zarr.json");
  });
});
