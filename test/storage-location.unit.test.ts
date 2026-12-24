/**
 * The dataset storage keys, pinned as literal strings (ADR 0194, #3319).
 *
 * The `public` strings are the keys every existing dataset is stored under, so none of them may ever
 * change. The expected values are written out here and never built from the module under test.
 *
 * CI TIER: unit-pure. Offline.
 */

import { describe, expect, test } from "bun:test";
import { DERIVATIVES_FOLDER } from "../backend/src/services/bucket-policy";
import { DERIVATIVE_PUBLIC_PREFIX } from "../shared/contract/derivatives";
import {
  DERIVATIVES_SEGMENT,
  type OldPublicRoot,
  STORAGE_LOCATIONS,
  type StagedRoot,
  type StorageLocation,
  StorageLocationError,
  type StorageRoot,
  allStorageRoots,
  archiveObjectKey,
  archivesPrefix,
  assertUnderOldRoot,
  assertUnderStagedRoot,
  derivativesPrefix,
  isBeingMoved,
  isPrepublishRoot,
  isStorageLocation,
  legacyArchiveObjectKey,
  migrationRoots,
  objectKey,
  objectsPrefix,
  objectsPrefixFromServer,
  objectsWirePrefix,
  otherObjectsPrefix,
  parseStorageLocation,
  promotionRoots,
  publicStorageRoot,
  qaPrefix,
  storageRoot,
  storageRootDatasetId,
  storageRootFromInput,
  storageRootWirePrefix,
  versionKey,
  versionPrefix,
  zarrKey,
  zarrPrefix,
} from "../shared/storage-location";

const ID = "nm000132";
const KEY = "SHA256E-s10--abcd.edf";
const text = (value: string): string => value;

/** Each family's builder, with the part of its key that follows the dataset's root. */
const FAMILIES: ReadonlyArray<[string, (root: StorageRoot) => string, string]> = [
  ["the root", (r) => r, ""],
  ["objects", objectsPrefix, "objects/"],
  ["one object", (r) => objectKey(r, KEY), "objects/SHA256E-s10--abcd.edf"],
  ["the credentials' prefix", objectsWirePrefix, "objects"],
  ["version", versionPrefix, "version/"],
  ["one manifest", (r) => versionKey(r, "v1.0.0.json"), "version/v1.0.0.json"],
  ["archives", archivesPrefix, "archives/"],
  ["one archive", (r) => archiveObjectKey(r, "v1.0.0"), "archives/nm000132_v1.0.0.zip"],
  ["one archive, old name", (r) => legacyArchiveObjectKey(r, "v1.0.0"), "archives/v1.0.0.zip"],
  ["zarr", zarrPrefix, "zarr/"],
  ["one zarr object", (r) => zarrKey(r, "index.json"), "zarr/index.json"],
  ["derivatives", derivativesPrefix, "nemar-derivatives/"],
  ["qa", qaPrefix, "qa/"],
];

describe("the key of each family", () => {
  test.each(FAMILIES)("%s", (_name, build, tail) => {
    expect(build(storageRoot(ID, "public"))).toBe(`nm000132/${tail}`);
    expect(build(publicStorageRoot(ID))).toBe(`nm000132/${tail}`);
    expect(build(storageRoot(ID, "prepublish"))).toBe(`prepublish/nm000132/${tail}`);
    expect(build(storageRoot(ID, "promoting"))).toBe(`prepublish/nm000132/${tail}`);
    // A move away from the public root is read there until it ends, and one back to it is not.
    expect(build(storageRoot(ID, "migrating"))).toBe(`nm000132/${tail}`);
    expect(build(storageRoot(ID, "returning"))).toBe(`prepublish/nm000132/${tail}`);
  });

  test("the root without its slash", () => {
    expect(storageRootWirePrefix(storageRoot(ID, "public"))).toBe("nm000132");
    expect(storageRootWirePrefix(storageRoot(ID, "prepublish"))).toBe("prepublish/nm000132");
  });

  test("the derivatives folder has one name in the module, the contract and the bucket policy", () => {
    expect(DERIVATIVES_SEGMENT).toBe(DERIVATIVES_FOLDER);
    expect(DERIVATIVES_SEGMENT).toBe(DERIVATIVE_PUBLIC_PREFIX);
  });
});

describe("a dataset being promoted", () => {
  test("names both ends", () => {
    const { source, destination } = promotionRoots(ID);
    expect(text(source)).toBe("prepublish/nm000132/");
    expect(text(destination)).toBe("nm000132/");
  });

  test("everything stored for any dataset is under both roots", () => {
    expect(allStorageRoots(ID).map(text)).toEqual(["prepublish/nm000132/", "nm000132/"]);
  });
});

describe("a private dataset that moves to `prepublish/`", () => {
  test("names both ends, the other way around", () => {
    const { source, destination } = migrationRoots(ID);
    expect(text(source)).toBe("nm000132/");
    expect(text(destination)).toBe("prepublish/nm000132/");
  });

  test("takes no writes, like any that is being moved", () => {
    expect(STORAGE_LOCATIONS.filter(isBeingMoved)).toEqual(["promoting", "migrating", "returning"]);
  });

  test.each([
    ["nm000132/objects", "prepublish/nm000132/objects"],
    ["nm000132/objects/", "prepublish/nm000132/objects"],
    ["prepublish/nm000132/objects", "nm000132/objects"],
    ["prepublish/nm000132/objects/", "nm000132/objects"],
  ])("the other place of %s is %s", (prefix, other) => {
    expect(otherObjectsPrefix(prefix)).toBe(other);
  });

  test.each([
    "",
    "objects",
    "nm000132",
    "nm000132/objects//",
    "staging/nm000132/objects",
    "x/nm000132/objects",
  ])("%p has no other place", (prefix) => expect(otherObjectsPrefix(prefix)).toBeNull());
});

describe("a value that is not a known location throws", () => {
  test.each([undefined, null, "", "PUBLIC", "private", " public", 0, {}])("%p", (value) => {
    expect(isStorageLocation(value)).toBe(false);
    expect(() => parseStorageLocation(value)).toThrow(StorageLocationError);
    expect(() => storageRoot(ID, value as StorageLocation)).toThrow(StorageLocationError);
  });

  test("and every known one parses to itself", () => {
    expect([...STORAGE_LOCATIONS]).toEqual([
      "public",
      "prepublish",
      "promoting",
      "migrating",
      "returning",
    ]);
    for (const location of STORAGE_LOCATIONS) expect(parseStorageLocation(location)).toBe(location);
  });
});

describe("a root given to a job", () => {
  test.each(["nm000132/", "prepublish/nm000132/"])("%s is taken as it is", (value) => {
    expect(text(storageRootFromInput(ID, value))).toBe(value);
  });

  test.each([
    undefined,
    null,
    "",
    "nm000132",
    "/nm000132/",
    "nm000133/",
    "prepublish/nm000133/",
    "prepublish/nm000132",
    "prepublish/",
    "staging/nm000132/",
    "nm000132//",
    "prepublish/../nm000132/",
    " nm000132/",
  ])("%p throws and is never read as the public root", (value) => {
    expect(() => storageRootFromInput(ID, value)).toThrow(StorageLocationError);
  });
});

describe("a dataset id that is not one has no root", () => {
  test.each(["", "nm00132", "nm0001320", "prepublish", "../nm000132", "nm000132/", "NM000132"])(
    "%p",
    (id) => {
      expect(() => publicStorageRoot(id)).toThrow(StorageLocationError);
      expect(() => storageRoot(id, "prepublish")).toThrow(StorageLocationError);
      expect(() => promotionRoots(id)).toThrow(StorageLocationError);
    },
  );

  test("a root gives its dataset back, and a string that is no root throws", () => {
    expect(storageRootDatasetId(storageRoot(ID, "public"))).toBe(ID);
    expect(storageRootDatasetId(storageRoot(ID, "prepublish"))).toBe(ID);
    expect(isPrepublishRoot(storageRoot(ID, "public"))).toBe(false);
    expect(isPrepublishRoot(storageRoot(ID, "prepublish"))).toBe(true);
    for (const bad of ["nm000132", "prepublish/", "staging/nm000132/"]) {
      expect(() => storageRootDatasetId(bad as StorageRoot)).toThrow(StorageLocationError);
    }
  });
});

describe("the prefix a server answer names", () => {
  test.each([
    ["nm000132/objects", "nm000132/objects"],
    ["nm000132/objects/", "nm000132/objects"],
    ["prepublish/nm000132/objects", "prepublish/nm000132/objects"],
    ["prepublish/nm000132/objects/", "prepublish/nm000132/objects"],
  ])("%s is used as %s", (prefix, expected) => {
    expect(objectsPrefixFromServer(ID, prefix)).toBe(expected);
  });

  test.each([undefined, null, "", 7])("a missing one (%p) throws and says so", (prefix) => {
    expect(() => objectsPrefixFromServer(ID, prefix)).toThrow(/does not say where/);
  });

  test.each([
    "nm000133/objects",
    "nm000132",
    "objects",
    "staging/pr-1/nm000132/objects",
    "nm000132/objects//",
    "/",
  ])("one that is not this dataset's (%s) throws", (prefix) => {
    expect(() => objectsPrefixFromServer(ID, prefix)).toThrow(/not this dataset's storage/);
  });
});

describe("what may be deleted as an old file of a move", () => {
  const { source, destination } = migrationRoots(ID);

  test("a key under the dataset's own public root, and no other", () => {
    expect(() => assertUnderOldRoot(source, objectKey(source, KEY))).not.toThrow();
    for (const key of [
      objectKey(destination, KEY),
      "nm000133/objects/x",
      "nm000132",
      "",
      `${source}archives/../../nm000133/x`,
      `${source}zarr/%2E%2e/x`,
      `${source}zarr/./x`,
      `${source}..`,
    ]) {
      expect(() => assertUnderOldRoot(source, key)).toThrow(StorageLocationError);
    }
  });

  test("a root that is not one of a move is refused, whatever the key", () => {
    // @ts-expect-error the staged root is where the files are, and the type says so
    const staged: OldPublicRoot = destination;
    // @ts-expect-error a public root is the dataset itself, unless a move names it
    const plain: OldPublicRoot = publicStorageRoot(ID);
    expect(plain).toBe(source);
    for (const bad of [staged, "" as OldPublicRoot, "staging/" as OldPublicRoot]) {
      expect(() => assertUnderOldRoot(bad, `${bad}objects/x`)).toThrow(StorageLocationError);
    }
    // And the delete of staged copies still refuses this root, by type and when it runs.
    // @ts-expect-error
    const asStaged: StagedRoot = source;
    expect(() => assertUnderStagedRoot(asStaged, objectKey(source, KEY))).toThrow(
      StorageLocationError,
    );
  });
});

describe("what may be deleted as a staged copy", () => {
  const { source, destination } = promotionRoots(ID);

  test("a key under the dataset's own staged root, and no other", () => {
    expect(() => assertUnderStagedRoot(source, objectKey(source, KEY))).not.toThrow();
    for (const key of [
      objectKey(destination, KEY),
      "prepublish/nm000133/objects/x",
      "prepublish/access-probe.txt",
      "prepublish/nm000132",
      "",
      // Under the root as text, and elsewhere, or not as written, once a URL parser has read it.
      `${source}archives/../../nm000133/x`,
      `${source}zarr/%2E%2e/x`,
      `${source}zarr/./x`,
      `${source}..`,
    ]) {
      expect(() => assertUnderStagedRoot(source, key)).toThrow(StorageLocationError);
    }
  });

  test("a root that is not a staged one is refused, whatever the key", () => {
    // @ts-expect-error the public root is not a staged one, and the type says so
    const root: StagedRoot = destination;
    for (const bad of [root, "prepublish/" as StagedRoot, "" as StagedRoot]) {
      expect(() => assertUnderStagedRoot(bad, `${bad}objects/x`)).toThrow(StorageLocationError);
    }
  });
});
