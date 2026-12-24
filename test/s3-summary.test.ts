/** Exercise loadSummary's verbatim body, version normalization and 404 contract over loopback. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadSummary } from "../backend/src/services/s3";
import { publicStorageRoot } from "../shared/storage-location";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const TEST_DATASET = "xx000001";
const TEST_VERSION = "1.0.0";
const SUMMARY_KEY = `${TEST_DATASET}/version/v${TEST_VERSION}-summary.json`;

const FIXTURE_BODY = JSON.stringify({
  dataset_id: TEST_DATASET,
  version: TEST_VERSION,
  totals: { files: 0, bytes: 0 },
  _test: "s3-summary.test.ts fixture",
});

const BUCKET = "test-s3-summary";
let s3: S3Standin;

function s3Options() {
  return {
    bucket: BUCKET,
    region: "us-east-2",
    accessKeyId: "fixture-key",
    secretAccessKey: "fixture-secret",
    endpointUrl: `${s3.url}/${BUCKET}`,
  };
}

describe("S3 loadSummary - loopback bucket", () => {
  beforeAll(() => {
    s3 = startS3Standin({ region: "us-east-2" });
    s3.putObject(BUCKET, SUMMARY_KEY, new TextEncoder().encode(FIXTURE_BODY));
  });
  afterAll(() => s3.stop());

  test("returns JSON body verbatim for an existing summary key", async () => {
    const opts = s3Options();
    const raw = await loadSummary(opts, publicStorageRoot(TEST_DATASET), TEST_VERSION);
    expect(raw).not.toBeNull();
    expect(raw).toBe(FIXTURE_BODY);
    // Round-trip parse to confirm the bytes are valid JSON, not e.g. an
    // S3 error document we accidentally accepted.
    const parsed = JSON.parse(raw as string) as { dataset_id: string; version: string };
    expect(parsed.dataset_id).toBe(TEST_DATASET);
    expect(parsed.version).toBe(TEST_VERSION);
  });

  test("normalizes v-prefix on the version argument", async () => {
    const opts = s3Options();
    // Caller passes `v1.0.0`; loadSummary should not double-prefix the
    // key to `vv1.0.0-summary.json`. Both `1.0.0` and `v1.0.0` must
    // resolve to the same S3 key.
    const raw = await loadSummary(opts, publicStorageRoot(TEST_DATASET), `v${TEST_VERSION}`);
    expect(raw).toBe(FIXTURE_BODY);
  });

  test("returns null for an absent version (404 contract)", async () => {
    const opts = s3Options();
    const raw = await loadSummary(opts, publicStorageRoot(TEST_DATASET), "v9.9.9");
    expect(raw).toBeNull();
  });
});
