/** Exercise S3 deletion and prefix listing against the loopback S3 stand-in. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  deleteDatasetObjects,
  deleteObjects,
  deleteStagingObjects,
  listObjectKeys,
} from "../backend/src/services/s3";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const TEST_DATASET = "xx000001";
const BUCKET = "test-s3-deletion";
let s3: S3Standin;

beforeAll(() => {
  s3 = startS3Standin({ region: "us-east-2" });
});
afterAll(() => s3.stop());

function s3Options() {
  return {
    bucket: BUCKET,
    region: "us-east-2",
    accessKeyId: "fixture-key",
    secretAccessKey: "fixture-secret",
    endpointUrl: `${s3.url}/${BUCKET}`,
  };
}

function putTestObjects(keys: string[]) {
  for (const key of keys) s3.putObject(BUCKET, key, new TextEncoder().encode(key));
}

describe("S3 deletion - deleteObjects", () => {
  const testKeys = [
    `${TEST_DATASET}/objects/test-delete-1.txt`,
    `${TEST_DATASET}/objects/test-delete-2.txt`,
  ];

  beforeAll(() => putTestObjects(testKeys));

  test("deletes multiple objects in a single call", async () => {
    const s3Opts = s3Options();
    const prefix = `${TEST_DATASET}/objects/test-delete-`;
    expect(await listObjectKeys(s3Opts, prefix)).toEqual(testKeys);
    const result = await deleteObjects(s3Opts, testKeys);

    expect(result.deleted).toBe(2);
    expect(result.failed).toHaveLength(0);

    // Verify objects are gone
    const remaining = await listObjectKeys(s3Opts, prefix);
    expect(remaining).toHaveLength(0);
  });

  test("returns zero for empty key list", async () => {
    const s3Opts = s3Options();
    const result = await deleteObjects(s3Opts, []);
    expect(result.deleted).toBe(0);
    expect(result.failed).toHaveLength(0);
  });

  test("handles non-existent keys gracefully", async () => {
    const s3Opts = s3Options();
    const result = await deleteObjects(s3Opts, [`${TEST_DATASET}/objects/does-not-exist.txt`]);
    // S3 reports non-existent keys as successfully deleted
    expect(result.deleted).toBe(1);
    expect(result.failed).toHaveLength(0);
  });
});

describe("S3 deletion - deleteDatasetObjects", () => {
  const testKeys = [
    `${TEST_DATASET}/objects/ds-test-1.txt`,
    `${TEST_DATASET}/version/v99.99.99.json`,
    `${TEST_DATASET}/archives/v99.99.99.zip`,
  ];

  beforeAll(() => putTestObjects(testKeys));

  test("deletes objects across all three prefixes", async () => {
    const s3Opts = s3Options();
    const result = await deleteDatasetObjects(s3Opts, TEST_DATASET, false, []);

    expect(result.deleted).toBeGreaterThanOrEqual(3);
    expect(result.failed).toHaveLength(0);

    // Verify all prefixes are empty
    for (const prefix of ["objects/", "version/", "archives/"]) {
      const keys = await listObjectKeys(s3Opts, `${TEST_DATASET}/${prefix}`);
      expect(keys).toHaveLength(0);
    }
  });

  test("returns zero for dataset with no objects", async () => {
    const s3Opts = s3Options();
    const result = await deleteDatasetObjects(s3Opts, TEST_DATASET, false, []);
    expect(result.deleted).toBe(0);
    expect(result.failed).toHaveLength(0);
  });

  test("throws for invalid dataset ID", async () => {
    const s3Opts = s3Options();
    await expect(deleteDatasetObjects(s3Opts, "bad-id", false, [])).rejects.toThrow(
      'Invalid dataset ID for deletion: "bad-id"',
    );
    await expect(deleteDatasetObjects(s3Opts, "../escape", false, [])).rejects.toThrow(
      "Invalid dataset ID for deletion",
    );
  });
});

describe("S3 deletion - both roots of a dataset", () => {
  const ID = "xx000001";
  const NEIGHBOR = "xx000002";
  const FOLDER = `nemar-floor_1.0.0_v1.0.0_zarr_job_${"a".repeat(24)}`;
  const at = (root: string, id: string) => [
    `${root}${id}/objects/blob`,
    `${root}${id}/version/v1.0.0.json`,
    `${root}${id}/nemar-derivatives/${FOLDER}/kept.json`,
    `${root}${id}/nemar-derivatives/other/gone.json`,
  ];
  const own = [...at("prepublish/", ID), ...at("", ID)];
  const neighbor = [...at("prepublish/", NEIGHBOR), ...at("", NEIGHBOR)];
  const keptUnder = (root: string) => `${root}${ID}/nemar-derivatives/${FOLDER}/kept.json`;

  const stored = async () =>
    [
      ...(await listObjectKeys(s3Options(), "prepublish/")),
      ...(await listObjectKeys(s3Options(), "xx")),
    ].sort();

  beforeEach(() => putTestObjects([...own, ...neighbor]));
  afterEach(() => s3.clearFaults());

  test("clears both, and leaves a neighboring dataset's objects under both", async () => {
    const result = await deleteDatasetObjects(s3Options(), ID, false, []);
    expect(result).toEqual({ deleted: own.length, failed: [] });
    expect(await stored()).toEqual([...neighbor].sort());
  });

  test("a kept derivative folder survives under both", async () => {
    const result = await deleteDatasetObjects(s3Options(), ID, false, [
      `${ID}/nemar-derivatives/${FOLDER}/`,
    ]);
    expect(result).toEqual({ deleted: own.length - 2, failed: [] });
    expect(await stored()).toEqual([...neighbor, keptUnder("prepublish/"), keptUnder("")].sort());
  });

  test.each([
    ["staged", "prepublish/", ""],
    ["public", "", "prepublish/"],
  ])(
    "the %s root cannot be listed: reported, and the other is still cleared",
    async (_name, bad, good) => {
      s3.inject("ListObjectsV2", { code: "AccessDenied", status: 403, key: `${bad}${ID}/` });
      const result = await deleteDatasetObjects(s3Options(), ID, false, []);
      s3.clearFaults();
      expect(result.deleted).toBe(4);
      expect(result.failed.map((f) => f.key)).toEqual([`${bad}${ID}/*`]);
      expect(result.failed[0]?.error).toContain("403");
      expect(await stored()).toEqual([...neighbor, ...at(bad, ID)].sort());
      expect(await listObjectKeys(s3Options(), `${good}${ID}/`)).toEqual([]);
    },
  );

  test("a delete refused under one root is reported by key, and the other root is still cleared", async () => {
    const refused = `prepublish/${ID}/objects/blob`;
    s3.inject("DeleteObjectsItem", { code: "AccessDenied", status: 403, key: refused });
    const result = await deleteDatasetObjects(s3Options(), ID, false, []);
    expect(result.deleted).toBe(own.length - 1);
    expect(result.failed.map((f) => f.key)).toEqual([refused]);
    expect(await stored()).toEqual([...neighbor, refused].sort());
  });
});

describe("S3 deletion - deleteStagingObjects", () => {
  const PR_NUMBER = 99999;
  const stagingKeys = [
    `staging/pr-${PR_NUMBER}/${TEST_DATASET}/objects/staged-1.txt`,
    `staging/pr-${PR_NUMBER}/${TEST_DATASET}/objects/staged-2.txt`,
  ];

  beforeAll(() => putTestObjects(stagingKeys));

  test("deletes all staging objects for a PR", async () => {
    const s3Opts = s3Options();
    const result = await deleteStagingObjects(s3Opts, PR_NUMBER, TEST_DATASET);

    expect(result.deleted).toBe(2);
    expect(result.failed).toHaveLength(0);

    // Verify staging is clean
    const remaining = await listObjectKeys(s3Opts, `staging/pr-${PR_NUMBER}/${TEST_DATASET}/`);
    expect(remaining).toHaveLength(0);
  });

  test("returns zero for empty staging area", async () => {
    const s3Opts = s3Options();
    const result = await deleteStagingObjects(s3Opts, 88888, TEST_DATASET);
    expect(result.deleted).toBe(0);
    expect(result.failed).toHaveLength(0);
  });

  test("throws for invalid dataset ID", async () => {
    const s3Opts = s3Options();
    await expect(deleteStagingObjects(s3Opts, 1, "invalid")).rejects.toThrow(
      "Invalid dataset ID for staging cleanup",
    );
  });

  test("throws for invalid PR number", async () => {
    const s3Opts = s3Options();
    await expect(deleteStagingObjects(s3Opts, 0, TEST_DATASET)).rejects.toThrow(
      "Invalid PR number for staging cleanup",
    );
    await expect(deleteStagingObjects(s3Opts, -1, TEST_DATASET)).rejects.toThrow(
      "Invalid PR number for staging cleanup",
    );
    await expect(deleteStagingObjects(s3Opts, 1.5, TEST_DATASET)).rejects.toThrow(
      "Invalid PR number for staging cleanup",
    );
  });
});
