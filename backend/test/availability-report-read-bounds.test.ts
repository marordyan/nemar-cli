/**
 * The availability report's version read is bounded (#3300), through its real entry point,
 * `verifyDatasetVersionS3WithManifest`, against a local S3 stand-in:
 *  - of the `<id>/objects/` listing it holds only the manifest's annex keys (and their chunks), and
 *    nothing with no manifest (`listingHeld`);
 *  - each S3 read (a list page, the manifest GET and its body) is aborted after the read timeout;
 *  - a `Content-Length` it cannot trust (an empty one, or one that counts encoded bytes) never lets
 *    an over-cap manifest be read whole.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import {
  SCHEDULED_MANIFEST_MAX_BYTES,
  SCHEDULED_VERSION_READ,
  type VersionReadLimits,
  verifyDatasetVersionS3WithManifest,
} from "../src/services/import-integrity";
import { declaredBodyLength } from "../src/services/s3";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ID = "nm000801";
const KEYS = ["SHA256E-s5--a.edf", "SHA256E-s6--b.edf", "SHA256E-s7--c.edf"];
const MANIFEST = JSON.stringify({
  files: Object.fromEntries(KEYS.map((key, i) => [`sub-0${i}/eeg/rec.edf`, { key, size: 5 + i }])),
});
/** Objects in the bucket that no manifest path names (other versions' content). */
const STRANGERS = ["SHA256E-s9--x.edf", "SHA256E-s9--y.edf", "SHA256E-s9--z.edf", "git-only"];

let s3: Server;
let manifest: () => Response;
let listing: () => Response;

function listBody(prefix: string, keys: string[]): string {
  const contents = keys
    .map(
      (key) =>
        `<Contents><Key>${prefix}${key}</Key><Size>${5 + KEYS.indexOf(key)}</Size></Contents>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`;
}

/** A response whose headers arrive and whose body never ends: only a timeout settles its read. */
const stalledBody = (head: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(head));
      },
    }),
  );

beforeAll(() => {
  s3 = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" && url.searchParams.get("list-type") === "2") return listing();
      if (/^\/[^/]+\/version\/v1\.0\.0\.json$/.test(url.pathname)) return manifest();
      return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    },
  });
});

afterAll(() => {
  s3.stop(true);
});

beforeEach(() => {
  manifest = () => new Response(MANIFEST);
  listing = () => new Response(listBody(`${ID}/objects/`, [...KEYS, ...STRANGERS]));
});

function read(limits: VersionReadLimits = SCHEDULED_VERSION_READ) {
  const db = freshDb();
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, latest_version_doi)
     VALUES (?, ?, 1, ?, 0, ?)`,
    [ID, ID, `nemarDatasets/${ID}`, `10.82901/nemar.${ID}.v1.0.0`],
  );
  return verifyDatasetVersionS3WithManifest(
    {
      DB: realD1(db),
      ENVIRONMENT: "development",
      S3_BUCKET: "nemar",
      AWS_REGION: "us-east-2",
      AWS_ACCESS_KEY_ID: "test-access-key",
      AWS_SECRET_ACCESS_KEY: "test-secret-key",
      S3_ENDPOINT_URL: `http://127.0.0.1:${s3.port}`,
    } as Bindings,
    ID,
    undefined,
    limits,
  );
}

describe("the listing held at the call site", () => {
  test("is the manifest's annex keys that are in S3, not the rest of the listing", async () => {
    const result = await read();
    expect(result.listingHeld).toBe(KEYS.length);
    expect(result.integrity.complete).toBe(true);
    // The totals still count every listed object.
    expect(result.integrity.presentCount).toBe(KEYS.length);
  });

  test("is nothing with no manifest, while the count still covers the whole listing", async () => {
    manifest = () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    const result = await read();
    expect(result.files).toBeNull();
    expect(result.listingHeld).toBe(0);
    expect(result.integrity.presentCount).toBe(KEYS.length + STRANGERS.length);
  });
});

describe("each S3 read is bounded in time", () => {
  const SHORT = { ...SCHEDULED_VERSION_READ, readTimeoutMs: 300 };
  /** The read's outcome, or "still pending" if it has not settled 3 s in (ten timeouts). */
  const settled = (p: Promise<unknown>) =>
    Promise.race([
      p.then(
        () => "answered",
        (err: unknown) => `aborted: ${err instanceof Error ? err.name : String(err)}`,
      ),
      Bun.sleep(3_000).then(() => "still pending"),
    ]);

  test("a list page whose body never ends is aborted", async () => {
    listing = () => stalledBody('<?xml version="1.0"?><ListBucketResult>');
    expect(await settled(read(SHORT))).toMatch(/^aborted: /);
  });

  test("a manifest whose body never ends is aborted", async () => {
    manifest = () => stalledBody('{"files":{');
    expect(await settled(read(SHORT))).toMatch(/^aborted: /);
  });

  test("a manifest GET that never answers is aborted", async () => {
    manifest = () => new Promise<Response>(() => {}) as unknown as Response;
    expect(await settled(read(SHORT))).toMatch(/^aborted: /);
  });

  test("the scheduled limits carry a timeout", () => {
    expect(SCHEDULED_VERSION_READ.readTimeoutMs).toBeGreaterThan(0);
  });
});

describe("a Content-Length that cannot be trusted", () => {
  test("declaredBodyLength trusts only an all-digit length of an unencoded body", () => {
    const len = (headers: Record<string, string>) => declaredBodyLength(new Headers(headers));
    expect(len({ "content-length": "1234" })).toBe(1234);
    expect(len({ "content-length": "1234", "content-encoding": "identity" })).toBe(1234);
    expect(len({ "content-length": "" })).toBeNull();
    expect(len({ "content-length": "12x" })).toBeNull();
    expect(len({ "content-length": "-1" })).toBeNull();
    expect(len({ "content-length": "1.5" })).toBeNull();
    expect(len({})).toBeNull();
    expect(len({ "content-length": "1234", "content-encoding": "gzip" })).toBeNull();
  });

  test("a gzip manifest whose encoded length is under the cap and whose body is over it is refused", async () => {
    const over = MANIFEST.padEnd(SCHEDULED_MANIFEST_MAX_BYTES + 1, " ");
    const gzipped = Bun.gzipSync(new TextEncoder().encode(over));
    expect(gzipped.byteLength).toBeLessThan(SCHEDULED_MANIFEST_MAX_BYTES);
    manifest = () =>
      new Response(gzipped, {
        headers: { "content-encoding": "gzip", "content-length": String(gzipped.byteLength) },
      });
    await expect(read()).rejects.toThrow(
      `manifest_too_large: ${ID}@1.0.0 manifest is over the ${SCHEDULED_MANIFEST_MAX_BYTES}-byte cap; not read`,
    );
  });
});
