/**
 * `fetchObject` (src/lib/zarr-download/fetch-object.ts) against the real `Bun.serve` stand-in
 * of the serving bucket: what it verifies, what it retries, what it refuses, and that no
 * failure ever leaves a file at a final path or a temporary file behind.
 *
 * CI TIER: process. It serves a loopback `Bun.serve` stand-in; offline.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FetchObjectArgs,
  type FetchObjectResult,
  fetchObject,
  headObject,
} from "../src/lib/zarr-download/fetch-object";
import { createPublicFetcher } from "../src/lib/zarr-engine/http";
import { Gate, type S3Standin, startS3Standin } from "./helpers/s3-standin";

const KEY = "nm000001/zarr/sub-01/eeg/a.zarr/eeg_250hz/0/c/0/0";
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");

let stand: S3Standin;
let version: string;
let body: Uint8Array;
const fetcher = createPublicFetcher();

beforeAll(async () => {
  stand = await startS3Standin();
});
afterAll(() => stand.stop());
beforeEach(() => {
  stand.clearFaults();
  stand.requestLog.length = 0;
  stand.pace = { chunkBytes: 4096, delayMs: 0 };
  version = mkdtempSync(join(tmpdir(), "zarr-fetch-object-"));
  body = new Uint8Array(randomBytes(20_000));
  stand.put(KEY, body, { lastModified: Date.parse("2026-12-01T00:00:00Z") });
});
afterEach(() => rmSync(version, { recursive: true, force: true }));

const DEST = "sub-01/eeg/a.zarr/eeg_250hz/0/c/0/0";
const dest = () => join(version, DEST);
const tmpFiles = () => {
  const dir = join(version, ".nemar/tmp");
  return existsSync(dir) ? readdirSync(dir) : [];
};

function args(over: Partial<FetchObjectArgs> = {}): FetchObjectArgs {
  return {
    fetch: fetcher,
    url: `${stand.url}/${KEY}`,
    versionDir: version,
    destKey: DEST,
    recordKey: "eeg_250hz/0/c/0/0",
    verify: true,
    isMetadata: false,
    recheckIndex: async () => "unchanged",
    platform: process.platform,
    backoffMs: 2,
    ...over,
  };
}

/** After a failure nothing may be at the final path and no temporary file may remain. */
function expectNothingLeft(): void {
  expect(existsSync(dest())).toBe(false);
  expect(tmpFiles()).toEqual([]);
}

describe("a good object", () => {
  test("is renamed into place read-only with a record that says how it was verified", async () => {
    const r = await fetchObject(args());
    expect(r).toMatchObject({
      status: "ok",
      installed: true,
      record: {
        key: "eeg_250hz/0/c/0/0",
        size: body.length,
        digest: md5(body),
        algorithm: "md5-etag",
        etag: md5(body),
        last_modified: "Tue, 01 Dec 2026 00:00:00 GMT",
      },
    });
    expect(readFileSync(dest())).toEqual(Buffer.from(body));
    expect(statSync(dest()).mode & 0o777).toBe(0o444);
    expect(tmpFiles()).toEqual([]);
    if (r.status === "ok") {
      expect(r.record.mtime).toBe(new Date(statSync(dest()).mtimeMs).toISOString());
    }
  });

  test("a producer digest is checked with no extra request", async () => {
    const r = await fetchObject(args({ producerDigest: `md5:${md5(body)}` }));
    expect(r).toMatchObject({ status: "ok", record: { algorithm: "md5-producer" } });
    expect(stand.requests("", "HEAD")).toEqual([]);
    expect(stand.requests(KEY)).toHaveLength(1);
  });

  test("a wrong producer digest is rejected as an inconsistent store, and nothing is kept", async () => {
    const r = await fetchObject(args({ producerDigest: "0".repeat(32) }));
    expect(r.status).toBe("inconsistent");
    expectNothingLeft();
  });

  test("a producer digest in a form that is not an MD5 falls back to the ETag", async () => {
    const r = await fetchObject(args({ producerDigest: "sha256:abcd" }));
    expect(r).toMatchObject({ status: "ok", record: { algorithm: "md5-etag" } });
  });

  test("a multipart-style ETag falls back to the size check and records size", async () => {
    stand.put(KEY, body, { etag: `"${md5(body)}-3"` });
    const r = await fetchObject(args());
    expect(r).toMatchObject({
      status: "ok",
      record: { algorithm: "size", etag: `${md5(body)}-3`, digest: md5(body) },
    });
  });

  test("--no-verify skips the MD5 comparison but keeps the size check", async () => {
    stand.fault(KEY, { kind: "corrupt" });
    const r = await fetchObject(args({ verify: false }));
    // The corrupted bytes arrive at the declared length, so only the hash would have caught them.
    expect(r).toMatchObject({ status: "ok", record: { algorithm: "size" } });
    rmSync(dest());
    stand.clearFaults();
    stand.fault(KEY, { kind: "truncate", afterBytes: 100 });
    const cut = await fetchObject(args({ verify: false, attempts: 1 }));
    expect(cut.status).toBe("failed");
    expectNothingLeft();
  });

  test("a replacement is a new inode: a hard link to the old file keeps its bytes", async () => {
    await fetchObject(args());
    linkSync(dest(), join(version, "other-version"));
    const inode = statSync(dest()).ino;
    const next = new Uint8Array(randomBytes(5000));
    stand.put(KEY, next, { lastModified: Date.parse("2026-12-01T00:00:00Z") });
    await fetchObject(args());
    expect(statSync(dest()).ino).not.toBe(inode);
    expect(readFileSync(dest())).toEqual(Buffer.from(next));
    expect(readFileSync(join(version, "other-version"))).toEqual(Buffer.from(body));
  });

  test("beforeInstall can keep what is on disk: the arrived bytes are discarded", async () => {
    await fetchObject(args());
    const inode = statSync(dest()).ino;
    const r = await fetchObject(args({ beforeInstall: async () => "keep" }));
    expect(r).toMatchObject({ status: "ok", installed: false });
    expect(statSync(dest()).ino).toBe(inode);
    expect(tmpFiles()).toEqual([]);
  });
});

describe("a bad transfer is never renamed into place", () => {
  test("an ended connection is retried, then succeeds", async () => {
    stand.fault(KEY, { kind: "truncate", afterBytes: 5000, times: 1 });
    const r = await fetchObject(args());
    expect(r.status).toBe("ok");
    expect(stand.requests(KEY, "GET")).toHaveLength(2);
    expect(readFileSync(dest())).toEqual(Buffer.from(body));
  });

  test("an ended connection that never recovers fails as infrastructure", async () => {
    stand.fault(KEY, { kind: "truncate", afterBytes: 5000 });
    const r = await fetchObject(args());
    expect(r).toMatchObject({ status: "failed", infrastructure: true, outOfSpace: false });
    // Three attempts; Bun's own client may repeat a GET once on a reused connection.
    expect(stand.requests(KEY, "GET").length).toBeGreaterThanOrEqual(3);
    expect(stand.requests(KEY, "GET").length).toBeLessThanOrEqual(6);
    expectNothingLeft();
  });

  test("a body shorter than its ETag says (honest Content-Length) is rejected", async () => {
    stand.fault(KEY, { kind: "short", keepBytes: 7000 });
    const r = await fetchObject(args());
    expect(r).toMatchObject({ status: "failed", infrastructure: true });
    expect((r as { reason: string }).reason).toMatch(/ETag/);
    expectNothingLeft();
  });

  test("a corrupted body is rejected, and a clean retry is accepted", async () => {
    stand.fault(KEY, { kind: "corrupt", times: 1 });
    const r = await fetchObject(args());
    expect(r.status).toBe("ok");
    expect(readFileSync(dest())).toEqual(Buffer.from(body));
    rmSync(dest());
    stand.fault(KEY, { kind: "corrupt" });
    expect((await fetchObject(args())).status).toBe("failed");
    expectNothingLeft();
  });

  test("a stalled transfer times out and leaves nothing", async () => {
    const gate = new Gate();
    stand.fault(KEY, { kind: "hold", afterBytes: 4096, gate });
    const r = await fetchObject(args({ stallMs: 150, attempts: 1 }));
    expect(r).toMatchObject({ status: "failed" });
    expect((r as { reason: string }).reason).toMatch(/stalled/);
    gate.release();
    expectNothingLeft();
  });

  test("the run's abort signal stops a transfer and leaves nothing", async () => {
    const gate = new Gate();
    stand.fault(KEY, { kind: "hold", afterBytes: 4096, gate });
    const controller = new AbortController();
    const pending = fetchObject(args({ signal: controller.signal }));
    await gate.reached;
    controller.abort();
    const r = await pending;
    expect(r).toMatchObject({ status: "failed" });
    gate.release();
    expectNothingLeft();
  });
});

describe("statuses", () => {
  test("5xx and 429 are retried with backoff", async () => {
    stand.fault(KEY, { kind: "status", status: 503, times: 1 });
    stand.fault(KEY, { kind: "status", status: 429, times: 1 });
    expect((await fetchObject(args())).status).toBe("ok");
    expect(stand.requests(KEY)).toHaveLength(3);
  });

  test("a 503 that never ends fails as infrastructure after the attempts", async () => {
    stand.fault(KEY, { kind: "status", status: 503 });
    const r = await fetchObject(args());
    expect(r).toMatchObject({ status: "failed", infrastructure: true, httpStatus: 503 });
    expect(stand.requests(KEY)).toHaveLength(3);
    expectNothingLeft();
  });

  test("a 404 is evidence of absence, not infrastructure, and is not retried", async () => {
    stand.fault(KEY, { kind: "status", status: 404 });
    const r = await fetchObject(args());
    expect(r).toMatchObject({ status: "failed", infrastructure: false, httpStatus: 404 });
    expect(stand.requests(KEY)).toHaveLength(1);
  });

  test("a 403 with index.json unchanged is retried 3 times, then fails the run", async () => {
    let rechecks = 0;
    const r = await fetchObject(
      args({
        url: `${stand.url}/nm000001/zarr/absent-key`,
        recheckIndex: async () => {
          rechecks++;
          return "unchanged";
        },
      }),
    );
    expect(r).toMatchObject({ status: "failed", infrastructure: true, httpStatus: 403 });
    expect(stand.requests("nm000001/zarr/absent-key")).toHaveLength(4);
    expect(rechecks).toBe(4);
    expectNothingLeft();
  });

  test("a 403 with index.json changed is an inconsistent store, at once", async () => {
    const r = await fetchObject(
      args({
        url: `${stand.url}/nm000001/zarr/absent-key`,
        recheckIndex: async () => "changed",
      }),
    );
    expect(r.status).toBe("inconsistent");
    expect((r as { reason: string }).reason).toMatch(/re-converted/);
    expect(stand.requests("nm000001/zarr/absent-key")).toHaveLength(1);
  });

  test("a 403 when index.json cannot be re-checked fails the run", async () => {
    const r = await fetchObject(
      args({
        url: `${stand.url}/nm000001/zarr/absent-key`,
        recheckIndex: async () => "unknown",
      }),
    );
    expect(r).toMatchObject({ status: "failed", infrastructure: true, httpStatus: 403 });
  });

  test("a 403 that clears on retry is fetched", async () => {
    stand.fault(KEY, { kind: "status", status: 403, times: 2 });
    expect((await fetchObject(args())).status).toBe("ok");
  });
});

describe("newer than the index", () => {
  const indexTime = Date.parse("2026-12-01T00:00:00Z");

  test("a chunk modified after the index is inconsistent and is not downloaded", async () => {
    stand.put(KEY, body, { lastModified: indexTime + 5000 });
    const r = await fetchObject(args({ indexLastModifiedMs: indexTime }));
    expect(r.status).toBe("inconsistent");
    expectNothingLeft();
  });

  test("a chunk at the same second as the index is fine", async () => {
    stand.put(KEY, body, { lastModified: indexTime });
    expect((await fetchObject(args({ indexLastModifiedMs: indexTime }))).status).toBe("ok");
  });

  test("zarr.json objects are exempt", async () => {
    stand.put(KEY, body, { lastModified: indexTime + 5000 });
    const r = await fetchObject(args({ indexLastModifiedMs: indexTime, isMetadata: true }));
    expect(r.status).toBe("ok");
  });
});

describe("refusals before any request", () => {
  test("an unsafe destination is refused and nothing is sent", async () => {
    const r = await fetchObject(args({ destKey: "../escape" }));
    expect(r).toMatchObject({ status: "failed" });
    expect(stand.requests(KEY)).toEqual([]);
  });

  test("a URL outside the host policy is refused by the public fetcher", async () => {
    const r = await fetchObject(args({ url: "http://example.com/x" }));
    expect(r).toMatchObject({ status: "failed" });
    expect(tmpFiles()).toEqual([]);
  });
});

describe("headObject", () => {
  test("reads the size, ETag and Last-Modified without a body", async () => {
    const h = await headObject(fetcher, `${stand.url}/${KEY}`);
    expect(h).toEqual({
      status: 200,
      size: body.length,
      etag: md5(body),
      lastModified: "Tue, 01 Dec 2026 00:00:00 GMT",
    });
  });

  test("an absent key is a 403 and a dead address is a null status", async () => {
    expect((await headObject(fetcher, `${stand.url}/nope`)).status).toBe(403);
    expect((await headObject(fetcher, "http://127.0.0.1:1/x")).status).toBeNull();
  });
});
