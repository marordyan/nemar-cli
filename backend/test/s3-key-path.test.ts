/**
 * A request about an object names that object and no other (#3323): `encodeKeyPath`, and every function that
 * puts a listed key into a request's path or into `x-amz-copy-source`, refuses a key whose path a URL parser
 * would resolve to another one, before a request leaves. Against the S3 stand-in, whose log shows what came.
 *
 * CI TIER: unit-pure. Loopback only.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hasDotSegment, publicStorageRoot } from "../../shared/storage-location.js";
import { type S3Standin, startS3Standin } from "../../test/scrub/helpers/s3-standin";
import {
  type PresignedUrlOptions,
  UnaddressableKeyError,
  applyObjectLockBatch,
  buildPublicObjectUrl,
  encodeKeyPath,
  fetchS3Object,
  generatePresignedGetUrl,
  generatePresignedPutUrls,
  headArchiveKey,
  waitForPublicPropagation,
} from "../src/services/s3";
import {
  type S3Io,
  completeMultipartCopy,
  copyObject,
  copyPart,
  createMultipartCopy,
  headObject,
  hideObject,
  readSmallObject,
} from "../src/services/s3-object-copy";

const BUCKET = "nemar";
const ROOT = "nm098765/objects/";
const OTHER = "nm098700/objects/other";
/** As text under one dataset, as a path at another's file. */
const UNADDRESSABLE = `${ROOT}x/../../../${OTHER}`;
const data = new TextEncoder().encode("theirs");

let s3: S3Standin;
let options: PresignedUrlOptions;
let io: S3Io;

beforeEach(() => {
  s3 = startS3Standin({ region: "us-east-2", modelChecksums: true });
  s3.putObject(BUCKET, OTHER, data);
  options = {
    bucket: BUCKET,
    region: "us-east-2",
    accessKeyId: "ASIASTANDINONLY00000",
    secretAccessKey: "standin-secret-never-real",
    endpointUrl: `${s3.url}/${BUCKET}`,
  };
  io = { options, onRequest: () => {} };
});
afterEach(() => {
  expect(s3.versions(BUCKET, OTHER).map((v) => [v.deleteMarker, v.lock])).toEqual([
    [false, undefined],
  ]);
  s3.stop();
});

describe("the path of a key", () => {
  test.each([
    UNADDRESSABLE,
    "a/./b",
    "a/..",
    "a/.",
    "..",
    ".",
    "../a",
    // A URL parser takes these for dots as well.
    "a/%2e%2e/b",
    "a/%2E/b",
    "a/.%2e/b",
    "a/%2e./b",
  ])("%s has none", (key) => {
    expect(hasDotSegment(key)).toBe(true);
    expect(() => encodeKeyPath(key)).toThrow(UnaddressableKeyError);
    // Some messages are printed where anyone may read them.
    expect(new UnaddressableKeyError().message).not.toContain(key);
  });

  test.each([
    "nm000132/objects/SHA256E-s10--abcd.set",
    "a store/.zattrs+x",
    "a..b/..c/d../...",
    "a//b/",
    "a/%2f%2e%2e/b",
    "a/%252e%252e/b",
    "a\\..\\b",
    "a/ ../b",
    "a/\t../b",
    "a?b#c;d&e=f",
    "é/ü/日本",
    "WORM-s1-m1--sub/deep,32dir/a%b.edf",
  ])("%s comes out of a URL as it went in", (key) => {
    expect(hasDotSegment(key)).toBe(false);
    const path = new URL(`https://bucket.example/${encodeKeyPath(key)}`).pathname;
    expect(path.slice(1).split("/").map(decodeURIComponent).join("/")).toBe(key);
  });
});

describe("no request leaves for a key without a path", () => {
  const source = { key: UNADDRESSABLE, etag: '"x"' };
  const fine = { key: `${ROOT}fine`, etag: '"x"' };
  const REQUESTS: ReadonlyArray<[string, () => Promise<unknown>]> = [
    ["a look at it", () => headObject(io, UNADDRESSABLE)],
    ["a read", () => readSmallObject(io, UNADDRESSABLE)],
    ["a copy from it", () => copyObject(io, source, `${ROOT}y`, "SHA256")],
    ["a copy to it", () => copyObject(io, fine, UNADDRESSABLE, "SHA256")],
    ["a copy in parts to it", () => createMultipartCopy(io, UNADDRESSABLE, {})],
    [
      "a part of it",
      () => copyPart(io, source, `${ROOT}y`, "id", { number: 1, first: 0, last: 1 }),
    ],
    ["the end of a copy in parts", () => completeMultipartCopy(io, UNADDRESSABLE, "id", [], 0)],
    ["a delete", () => hideObject(io, UNADDRESSABLE, s3.current(BUCKET, OTHER)?.etag as string)],
    ["the data plane's read", () => fetchS3Object(options, UNADDRESSABLE, { method: "GET" })],
    ["an archive's check", () => headArchiveKey(options, UNADDRESSABLE)],
  ];
  test.each(REQUESTS)("%s", async (_name, send) => {
    await expect(send()).rejects.toThrow();
    expect(s3.log).toEqual([]);
  });

  test("nor for an address that the parser reads otherwise for another reason", async () => {
    const odd: S3Io = { ...io, options: { ...options, endpointUrl: `${options.endpointUrl}#` } };
    await expect(headObject(odd, `${ROOT}fine`)).rejects.toThrow(UnaddressableKeyError);
    expect(s3.log).toEqual([]);
  });

  test("the addresses that are built from the bare key refuse a lone dot too", async () => {
    for (const key of ["a/./b", "a/%2e/b", "a/%2E%2e/b"]) {
      expect(() => buildPublicObjectUrl(options, key)).toThrow(`Invalid S3 key: ${key}`);
      await expect(generatePresignedGetUrl(options, key)).rejects.toThrow("Invalid S3 key");
      await expect(
        generatePresignedPutUrls(options, { prefix: "nm098765/objects", files: [key] }),
      ).rejects.toThrow("Invalid file path");
    }
  });
});

describe("a listed key without a path, at a public root", () => {
  beforeEach(() => {
    s3.putObject(BUCKET, `${ROOT}a`, data);
    s3.putObject(BUCKET, UNADDRESSABLE, data);
    s3.putObject(BUCKET, `${ROOT}z`, data);
  });

  test("the lock of its page: the others are locked, it is a failure, and no other object is asked for", async () => {
    const result = await applyObjectLockBatch(options, publicStorageRoot("nm098765"));
    expect(result).toMatchObject({ locked: 2, hasMore: false });
    expect(result.failed.map((f) => f.key)).toEqual([UNADDRESSABLE]);
    expect(result.failed[0]?.error).toContain("cannot be written as a path");
    expect(s3.current(BUCKET, `${ROOT}z`)?.lock).toBeDefined();
    expect(s3.log.filter((e) => e.key.startsWith("nm098700"))).toEqual([]);
  });

  test("the check that a publication can be read does not ask about another file, and does not fail", async () => {
    s3.putDeleteMarker(BUCKET, `${ROOT}a`);
    const result = await waitForPublicPropagation(options, publicStorageRoot("nm098765"), {
      maxAttempts: 1,
      delayMs: 1,
    });
    expect(result).toMatchObject({ checked: false, propagated: false, attempts: 0 });
    expect(s3.log.map((e) => e.op)).toEqual(["ListObjectsV2"]);
  });
});
