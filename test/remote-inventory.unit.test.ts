/**
 * The inventory of a dataset's remote and the size verdict taken from it (#1934).
 *
 * `listS3Inventory` has two answers and no third: the whole prefix, or `unavailable` with the
 * reason. These tests ask it of the repository's S3 stand-in (a real HTTP server on 127.0.0.1,
 * real Signature Version 4 requests) and, for answers the stand-in cannot give (a listing cut
 * short without a next page, a repeated token, a redirect), of a scripted Bun.serve on loopback.
 * `checkSizes` is pure. No request leaves the machine and the credentials are dummy strings.
 *
 * CI TIER: unit-pure. Hermetic: loopback stand-ins only, no git-annex, no child process.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { objectsPrefix, publicStorageRoot } from "../shared/storage-location";
import { checkSizes, listS3Inventory, s3Inventory } from "../src/lib/upload/remote-inventory";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const REGION = "us-east-2";
const BUCKET = "inventory-test";
const CREDS = {
  accessKeyId: "ASIATESTDUMMY000004",
  secretAccessKey: "dummySecretAccessKeyForInventory",
  sessionToken: "dummy-session-token",
};
const KEY_A = "SHA256E-s4096--aaaa.edf";
const KEY_B = "SHA256E-s3000--bbbb.edf";
const KEY_C = "SHA256E-s10--cccc.edf";

let standin: S3Standin;
beforeAll(() => {
  standin = startS3Standin({ region: REGION });
});
afterEach(() => {
  standin.clearFaults();
  standin.setPageSize(1000);
});
afterAll(() => standin?.stop());

const put = (id: string, name: string, bytes: number) =>
  standin.putObject(BUCKET, `${id}/objects/${name}`, new Uint8Array(bytes));

const list = (id: string, extra: Partial<Parameters<typeof listS3Inventory>[0]> = {}) =>
  listS3Inventory({
    bucket: BUCKET,
    region: REGION,
    prefix: objectsPrefix(publicStorageRoot(id)),
    credentials: CREDS,
    testEndpoint: standin.url,
    retryWaitsMs: [1, 1],
    ...extra,
  });

const listingsOf = (id: string) =>
  standin.calls("ListObjectsV2").filter((c) => c.key === `${id}/objects/`).length;
const answered = (status: number) =>
  standin.calls("ListObjectsV2").filter((c) => c.status === status).length;

describe("listS3Inventory against the S3 stand-in", () => {
  test("lists every object under the prefix with its size, and nothing outside it", async () => {
    const id = "nm099960";
    put(id, KEY_A, 4096);
    put(id, KEY_B, 3000);
    put(id, "annex-uuid", 37);
    standin.putObject(BUCKET, `nm099961/objects/${KEY_C}`, new Uint8Array(10));
    standin.putObject(BUCKET, `${id}/other/${KEY_C}`, new Uint8Array(10));
    const got = await list(id);
    expect(got.status).toBe("listed");
    if (got.status !== "listed") return;
    expect(Object.fromEntries(got.sizes)).toEqual({
      [KEY_A]: 4096,
      [KEY_B]: 3000,
      "annex-uuid": 37,
    });
    expect(got.pages).toBe(1);
  });

  test("whole means whole: three keys at two a page are all found, on two pages", async () => {
    const id = "nm099962";
    put(id, KEY_A, 4096);
    put(id, KEY_B, 3000);
    put(id, KEY_C, 10);
    standin.setPageSize(2);
    const before = listingsOf(id);
    const got = await list(id);
    expect(got.status).toBe("listed");
    if (got.status !== "listed") return;
    expect(got.pages).toBe(2);
    expect(listingsOf(id) - before).toBe(2);
    expect(got.sizes.get(KEY_C)).toBe(10);
    expect(got.sizes.size).toBe(3);
    // And the verdict over it: the key on the second page is present.
    const check = checkSizes(new Map([["c.edf", KEY_C]]), got.sizes);
    expect(check).toMatchObject({ checked: 1, wrongSize: [], notAtRemote: [] });
  });

  test("a prefix accepts its trailing slash or not, and an empty dataset lists as empty", async () => {
    const got = await list("nm099963", { prefix: "nm099963/objects" });
    expect(got).toMatchObject({ status: "listed", pages: 1 });
    if (got.status === "listed") expect(got.sizes.size).toBe(0);
  });

  test("keys with characters XML and URLs escape come back as their own characters", async () => {
    const id = "nm099964";
    const odd = "SHA256E-s5--dd dd+e&f<g>%h.edf";
    put(id, odd, 5);
    const got = await list(id);
    expect(got.status).toBe("listed");
    if (got.status === "listed") expect(got.sizes.get(odd)).toBe(5);
  });

  test("a multipart upload that never completed has no object: its key is not at the remote", async () => {
    const id = "nm099965";
    put(id, KEY_B, 3000);
    const open = await fetch(`${standin.url}/${BUCKET}/${id}/objects/${KEY_A}?uploads`, {
      method: "POST",
    });
    expect(open.status).toBe(200);
    expect(standin.openUploads()).toBeGreaterThan(0);
    const got = await list(id);
    expect(got.status).toBe("listed");
    if (got.status !== "listed") return;
    expect(got.sizes.has(KEY_A)).toBe(false);
    const check = checkSizes(new Map([["a.edf", KEY_A]]), got.sizes);
    expect(check.notAtRemote).toEqual([{ path: "a.edf", key: KEY_A }]);
  });

  test("403 is unavailable at once, never an empty listing", async () => {
    const id = "nm099966";
    put(id, KEY_A, 4096);
    standin.inject("ListObjectsV2", { status: 403, code: "AccessDenied", key: `${id}/objects/` });
    const before = answered(403);
    const got = await list(id);
    expect(got).toEqual({ status: "unavailable", reason: "page 1: HTTP 403 AccessDenied" });
    expect(answered(403) - before).toBe(1);
  });

  test("404 on the listing is unavailable too, not absence", async () => {
    const id = "nm099967";
    standin.inject("ListObjectsV2", { status: 404, code: "NoSuchBucket", key: `${id}/objects/` });
    const got = await list(id);
    expect(got).toEqual({ status: "unavailable", reason: "page 1: HTTP 404 NoSuchBucket" });
  });

  test("500 is tried three times and then unavailable", async () => {
    const id = "nm099968";
    put(id, KEY_A, 4096);
    standin.inject("ListObjectsV2", { status: 500, code: "InternalError", key: `${id}/objects/` });
    const before = answered(500);
    const got = await list(id);
    expect(got).toEqual({
      status: "unavailable",
      reason: "page 1: HTTP 500 InternalError, after 3 tries",
    });
    expect(answered(500) - before).toBe(3);
  });

  test("a 503 that passes on the third try gives the whole listing", async () => {
    const id = "nm099969";
    put(id, KEY_A, 4096);
    standin.inject("ListObjectsV2", {
      status: 503,
      code: "SlowDown",
      key: `${id}/objects/`,
      times: 2,
    });
    const got = await list(id);
    expect(got.status).toBe("listed");
    if (got.status === "listed") expect(got.sizes.get(KEY_A)).toBe(4096);
  });

  test("a fault on the second page discards the first: no partial map", async () => {
    const id = "nm099970";
    put(id, KEY_A, 4096);
    put(id, KEY_B, 3000);
    put(id, KEY_C, 10);
    standin.setPageSize(2);
    standin.inject("ListObjectsV2", {
      status: 403,
      code: "AccessDenied",
      key: `${id}/objects/`,
      after: 1,
    });
    const got = await list(id);
    expect(got).toEqual({ status: "unavailable", reason: "page 2: HTTP 403 AccessDenied" });
  });

  test("an expired credential is unavailable at once and says so, for the caller to renew", async () => {
    const id = "nm099971";
    standin.inject("ListObjectsV2", { status: 400, code: "ExpiredToken", key: `${id}/objects/` });
    const before = answered(400);
    const got = await list(id);
    expect(got).toEqual({
      status: "unavailable",
      reason: "page 1: HTTP 400 ExpiredToken",
      expired: true,
    });
    expect(answered(400) - before).toBe(1);
  });

  test("more pages than the limit is unavailable", async () => {
    const id = "nm099972";
    put(id, KEY_A, 4096);
    put(id, KEY_B, 3000);
    put(id, KEY_C, 10);
    standin.setPageSize(1);
    const got = await list(id, { maxPages: 2 });
    expect(got).toEqual({ status: "unavailable", reason: "the listing has more than 2 pages" });
  });

  test("no credentials, an empty prefix or another prefix than the remote's: no request is sent", async () => {
    const id = "nm099973";
    const before = standin.calls("ListObjectsV2").length;
    for (const credentials of [undefined, { accessKeyId: "", secretAccessKey: "" }]) {
      const got = await list(id, { credentials });
      expect(got).toEqual({
        status: "unavailable",
        reason: "there are no upload credentials to list the remote with",
      });
    }
    expect(await list(id, { prefix: "" })).toMatchObject({ status: "unavailable" });
    expect(await list(id, { prefix: "/" })).toMatchObject({ status: "unavailable" });
    expect(await list(id)).toMatchObject({ status: "listed" });
    expect(standin.calls("ListObjectsV2").length - before).toBe(1);
  });

  test("the environment's AWS keys are never used, and no reason holds a credential", async () => {
    const id = "nm099975";
    const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };
    process.env.AWS_ACCESS_KEY_ID = "ASIAENVIRONMENTKEY00";
    process.env.AWS_SECRET_ACCESS_KEY = "environmentSecretMustNotBeUsed";
    try {
      const before = standin.calls("ListObjectsV2").length;
      const none = await s3Inventory({
        bucket: BUCKET,
        region: REGION,
        prefix: objectsPrefix(publicStorageRoot(id)),
        testEndpoint: standin.url,
      })(undefined);
      expect(none.status).toBe("unavailable");
      expect(standin.calls("ListObjectsV2").length).toBe(before);
      standin.inject("ListObjectsV2", { status: 403, code: "AccessDenied", key: `${id}/objects/` });
      const refused = await list(id);
      const text = JSON.stringify([none, refused]);
      for (const secret of [
        CREDS.accessKeyId,
        CREDS.secretAccessKey,
        CREDS.sessionToken,
        "ASIAENVIRONMENTKEY00",
        "environmentSecretMustNotBeUsed",
        "Signature",
        "Authorization",
      ]) {
        expect(text).not.toContain(secret);
      }
    } finally {
      for (const [name, value] of [
        ["AWS_ACCESS_KEY_ID", saved.id],
        ["AWS_SECRET_ACCESS_KEY", saved.secret],
      ] as const) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    }
  });
});

describe("listS3Inventory against answers S3 should never give", () => {
  const PREFIX = "nm099980/objects/";
  const entry = (key: string, size: number | string) =>
    `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`;
  /** A page; `count` defaults to the entries in `inner`, and `null` leaves `KeyCount` out. */
  const page = (inner: string, truncated: boolean, token?: string, count?: number | null) => {
    const n = count === undefined ? (inner.match(/<Contents>/g) ?? []).length : count;
    return `<?xml version="1.0"?><ListBucketResult><Prefix>${PREFIX}</Prefix>${n === null ? "" : `<KeyCount>${n}</KeyCount>`}<EncodingType>url</EncodingType><IsTruncated>${truncated}</IsTruncated>${token ? `<NextContinuationToken>${token}</NextContinuationToken>` : ""}${inner}</ListBucketResult>`;
  };

  /** Ask a scripted server that answers the nth request with the nth response. */
  async function scripted(
    responses: Array<Response | string>,
    extra: Partial<Parameters<typeof listS3Inventory>[0]> = {},
    delayMs = 0,
  ) {
    let n = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        const next = responses[Math.min(n, responses.length - 1)] as Response | string;
        n += 1;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return typeof next === "string"
          ? new Response(next, { headers: { "content-type": "application/xml" } })
          : next.clone();
      },
    });
    try {
      const got = await listS3Inventory({
        bucket: BUCKET,
        region: REGION,
        prefix: PREFIX,
        credentials: CREDS,
        testEndpoint: `http://127.0.0.1:${server.port}`,
        retryWaitsMs: [1, 1],
        timeoutMs: 2000,
        ...extra,
      });
      return { got, requests: n };
    } finally {
      server.stop(true);
    }
  }

  test("a well-formed two-page listing is read in full (the control)", async () => {
    const { got, requests } = await scripted([
      page(entry(`${PREFIX}${KEY_A}`, 4096), true, "t1", 1),
      page(entry(`${PREFIX}${KEY_B}`, 3000), false, undefined, 1),
    ]);
    expect(requests).toBe(2);
    expect(got.status).toBe("listed");
    if (got.status === "listed") expect(got.sizes.size).toBe(2);
  });

  test("a space written as + is decoded, as S3 documents its url encoding", async () => {
    const { got } = await scripted([
      page(entry(`${PREFIX}SHA256E-s5--a+b%2Bc.edf`, 5), false, undefined, 1),
    ]);
    expect(got.status).toBe("listed");
    if (got.status === "listed") expect([...got.sizes.keys()]).toEqual(["SHA256E-s5--a b+c.edf"]);
  });

  const broken: Array<[string, Array<Response | string>, string]> = [
    [
      "cut short with no next page",
      [page(entry(`${PREFIX}${KEY_A}`, 4096), true)],
      "page 1: the answer is cut short and names no next page",
    ],
    [
      "a next-page token that repeats",
      [
        page(entry(`${PREFIX}${KEY_A}`, 4096), true, "same"),
        page(entry(`${PREFIX}${KEY_B}`, 3000), true, "same"),
      ],
      "page 2: the next-page token repeats",
    ],
    ["not a bucket listing", ["<html>ok</html>"], "page 1: the answer is not a bucket listing"],
    [
      "no statement of completeness",
      [
        `<ListBucketResult><KeyCount>1</KeyCount>${entry(`${PREFIX}${KEY_A}`, 4096)}</ListBucketResult>`,
      ],
      "page 1: the answer does not say whether it is complete",
    ],
    [
      "no count of its entries",
      [page(entry(`${PREFIX}${KEY_A}`, 4096), false, undefined, null)],
      "page 1: the answer does not say how many entries it holds",
    ],
    [
      "a body that stops before the closing tag",
      [page(entry(`${PREFIX}${KEY_A}`, 4096), false).replace("</ListBucketResult>", "")],
      "page 1: the answer does not end as a bucket listing does",
    ],
    [
      "a listing answered 206, not 200",
      [new Response(page(entry(`${PREFIX}${KEY_A}`, 4096), false), { status: 206 })],
      "page 1: HTTP 206",
    ],
    [
      "a count that disagrees with the entries",
      [page(entry(`${PREFIX}${KEY_A}`, 4096), false, undefined, 2)],
      "page 1: the answer says it holds 2 entries and 1 could be read",
    ],
    [
      "a key listed twice",
      [page(entry(`${PREFIX}${KEY_A}`, 4096) + entry(`${PREFIX}${KEY_A}`, 1000), false)],
      "page 1: a key is listed twice",
    ],
    [
      "a key outside the prefix",
      [page(entry(`nm099981/objects/${KEY_A}`, 4096), false)],
      "page 1: an entry is outside the prefix that was asked for",
    ],
    [
      "a size that is not a number",
      [page(entry(`${PREFIX}${KEY_A}`, "4096.5"), false)],
      "page 1: an entry's size is not a number",
    ],
    [
      "a key that is not valid percent-encoding",
      [page(entry(`${PREFIX}SHA256E-s5--%zz`, 5), false)],
      "page 1: an entry's key could not be decoded",
    ],
    [
      "a redirect, which is not followed",
      [new Response(null, { status: 301, headers: { location: "http://127.0.0.1:9/" } })],
      "page 1: HTTP 301, a redirect, not followed",
    ],
  ];
  for (const [name, responses, reason] of broken) {
    test(`${name}: unavailable, with no partial map`, async () => {
      const { got } = await scripted(responses);
      expect(got).toEqual({ status: "unavailable", reason });
    });
  }

  test("no answer within the time allowed is tried three times, then unavailable", async () => {
    const { got, requests } = await scripted(
      [page(entry(`${PREFIX}${KEY_A}`, 4096), false)],
      { timeoutMs: 40 },
      400,
    );
    expect(got).toEqual({
      status: "unavailable",
      reason: "page 1: no answer within 40 ms, after 3 tries",
    });
    expect(requests).toBe(3);
  });

  test("a page larger than the cap is unavailable, asked once", async () => {
    const big = Array.from({ length: 50 }, (_, i) => entry(`${PREFIX}SHA256E-s1--k${i}`, 1)).join(
      "",
    );
    const { got, requests } = await scripted([page(big, false)], { maxPageBytes: 512 });
    expect(got).toEqual({
      status: "unavailable",
      reason: "page 1: the answer is larger than 512 bytes",
    });
    expect(requests).toBe(1);
  });

  test("each page read is reported, in order", async () => {
    const pages: number[] = [];
    const { got } = await scripted(
      [
        page(entry(`${PREFIX}${KEY_A}`, 4096), true, "t1"),
        page(entry(`${PREFIX}${KEY_B}`, 3000), false),
      ],
      { onPage: (n) => pages.push(n) },
    );
    expect(got.status).toBe("listed");
    expect(pages).toEqual([1, 2]);
  });

  test("a redirect is asked once, and a server that never completes stops at the page limit", async () => {
    const redirect = await scripted([
      new Response(null, { status: 307, headers: { location: "http://127.0.0.1:9/" } }),
    ]);
    expect(redirect.requests).toBe(1);
    let n = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        n += 1;
        return new Response(page(entry(`${PREFIX}SHA256E-s1--k${n}`, 1), true, `t${n}`));
      },
    });
    try {
      const got = await listS3Inventory({
        bucket: BUCKET,
        region: REGION,
        prefix: PREFIX,
        credentials: CREDS,
        testEndpoint: `http://127.0.0.1:${server.port}`,
        maxPages: 4,
      });
      expect(got).toEqual({ status: "unavailable", reason: "the listing has more than 4 pages" });
      expect(n).toBe(4);
    } finally {
      server.stop(true);
    }
  });
});

describe("checkSizes: every annexed key against a complete listing", () => {
  const sizes = (entries: Record<string, number>) => new Map(Object.entries(entries));

  test("the declared size passes; shorter, longer and emptied are wrong sizes with both numbers", () => {
    const keys = new Map([
      ["ok.edf", KEY_A],
      ["short.edf", KEY_B],
      ["long.edf", KEY_C],
      ["emptied.edf", "SHA256E-s7--eeee.edf"],
    ]);
    const check = checkSizes(
      keys,
      sizes({ [KEY_A]: 4096, [KEY_B]: 1000, [KEY_C]: 11, "SHA256E-s7--eeee.edf": 0 }),
    );
    expect(check.checked).toBe(1);
    expect(check.notAtRemote).toEqual([]);
    expect(check.wrongSize).toEqual([
      { path: "emptied.edf", key: "SHA256E-s7--eeee.edf", declared: 7, found: 0 },
      { path: "long.edf", key: KEY_C, declared: 10, found: 11 },
      { path: "short.edf", key: KEY_B, declared: 3000, found: 1000 },
    ]);
  });

  test("a zero-byte file whose key declares 0 passes", () => {
    const key = "SHA256E-s0--e3b0.edf";
    expect(checkSizes(new Map([["empty.edf", key]]), sizes({ [key]: 0 }))).toEqual({
      checked: 1,
      unsized: 0,
      wrongSize: [],
      notAtRemote: [],
    });
  });

  test("absence is its own verdict, for sized and unsized keys alike", () => {
    const unsizedKey = "URL--https&c%%example.org%x";
    const check = checkSizes(
      new Map([
        ["gone.edf", KEY_A],
        ["gone-unsized", unsizedKey],
      ]),
      sizes({ "annex-uuid": 37 }),
    );
    expect(check.wrongSize).toEqual([]);
    expect(check.notAtRemote).toEqual([
      { path: "gone-unsized", key: unsizedKey },
      { path: "gone.edf", key: KEY_A },
    ]);
  });

  test("a listed key with no size field cannot be checked: unsized, and it does not fail", () => {
    const unsizedKey = "URL--https&c%%example.org%x";
    const check = checkSizes(
      new Map([
        ["u", unsizedKey],
        ["a.edf", KEY_A],
      ]),
      sizes({ [unsizedKey]: 123, [KEY_A]: 4096 }),
    );
    expect(check).toEqual({ checked: 1, unsized: 1, wrongSize: [], notAtRemote: [] });
  });

  test("the marker and objects that are no annexed key of this tree are ignored", () => {
    const check = checkSizes(
      new Map([["a.edf", KEY_A]]),
      sizes({ [KEY_A]: 4096, "annex-uuid": 37, [KEY_B]: 1, "stray.txt": 9 }),
    );
    expect(check).toEqual({ checked: 1, unsized: 0, wrongSize: [], notAtRemote: [] });
  });

  test("two paths with one key are each counted and each named", () => {
    const keys = new Map([
      ["a.edf", KEY_A],
      ["copy-of-a.edf", KEY_A],
    ]);
    expect(checkSizes(keys, sizes({ [KEY_A]: 4096 })).checked).toBe(2);
    expect(checkSizes(keys, sizes({ [KEY_A]: 1 })).wrongSize.map((f) => f.path)).toEqual([
      "a.edf",
      "copy-of-a.edf",
    ]);
  });

  test("a complete chunk set stands for an absent plain object; a wrong plain object beside it does not pass", () => {
    const key = "SHA256E-s10--chunked.edf";
    const chunks = { "SHA256E-s10-S6-C1--chunked.edf": 6, "SHA256E-s10-S6-C2--chunked.edf": 4 };
    const keys = new Map([["chunked.edf", key]]);
    expect(checkSizes(keys, sizes(chunks))).toMatchObject({ checked: 1, notAtRemote: [] });
    expect(checkSizes(keys, sizes({ "SHA256E-s10-S6-C1--chunked.edf": 6 })).notAtRemote).toEqual([
      { path: "chunked.edf", key },
    ]);
    expect(checkSizes(keys, sizes({ ...chunks, [key]: 3 })).wrongSize).toEqual([
      { path: "chunked.edf", key, declared: 10, found: 3 },
    ]);
  });
});
