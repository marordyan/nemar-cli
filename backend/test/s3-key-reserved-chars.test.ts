/**
 * `assertValidS3Key` refuses `#` and `?` (#1530), in every function that
 * builds a URL from a key, raw and URL-decoded.
 *
 * Both are structural delimiters to the WHATWG `URL` parser, and these
 * builders concatenate the key into a string before parsing it, so an
 * accepted key would be truncated at the delimiter (or would corrupt the
 * signed query string) rather than naming the object it claims to. The first
 * test shows that for real, so the rejection is pinned to the actual hazard
 * and not to a guess about it.
 */

import { describe, expect, test } from "bun:test";
import {
  type PresignedUrlOptions,
  buildPublicObjectUrl,
  fetchS3Object,
  generatePresignedGetUrl,
  generatePresignedPutUrls,
} from "../src/services/s3";

function options(): PresignedUrlOptions {
  return {
    bucket: "nemar",
    region: "us-east-2",
    accessKeyId: "AKIATEST",
    secretAccessKey: "secret",
  };
}

// Raw delimiter, and the percent-encoded form that only the decoded check sees.
const BAD_KEYS = [
  "nm000132/objects/SHA256E-s10--abcd#fragment.set",
  "nm000132/objects/SHA256E-s10--abcd?evil=1.set",
  "nm000132/objects/SHA256E-s10--abcd%23fragment.set",
  "nm000132/objects/SHA256E-s10--abcd%3Fevil=1.set",
  "#leading",
  "trailing?",
  // Control characters and half of a surrogate pair have no faithful form in an address.
  "nm000132/objects/a\tb.set",
  "nm000132/objects/a\nb.set",
  "nm000132/objects/a\rb.set",
  "nm000132/objects/a%09b.set",
  "nm000132/objects/a\u0001b.set",
  "nm000132/objects/a\u007fb.set",
  "nm000132/objects/a\ud800b.set",
  "nm000132/objects/a\udc00b.set",
];

async function rejection(run: () => unknown): Promise<Error | undefined> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  return undefined;
}

describe("the hazard is real", () => {
  test("new URL truncates a concatenated key at # and ?", () => {
    const base = "https://nemar.s3.us-east-2.amazonaws.com/";
    expect(new URL(`${base}nm000132/objects/a#b.set`).pathname).toBe("/nm000132/objects/a");
    expect(new URL(`${base}nm000132/objects/a?b.set`).pathname).toBe("/nm000132/objects/a");
  });
});

describe("assertValidS3Key refuses # and ?", () => {
  for (const bad of BAD_KEYS) {
    test(`buildPublicObjectUrl: ${JSON.stringify(bad)}`, async () => {
      const err = await rejection(() => buildPublicObjectUrl(options(), bad));
      expect(err?.message).toBe(`Invalid S3 key: ${bad}`);
    });

    test(`generatePresignedGetUrl: ${JSON.stringify(bad)}`, async () => {
      const err = await rejection(() => generatePresignedGetUrl(options(), bad));
      expect(err?.message).toBe(`Invalid S3 key: ${bad}`);
    });

    test(`fetchS3Object: ${JSON.stringify(bad)}`, async () => {
      const err = await rejection(() => fetchS3Object(options(), bad, { method: "HEAD" }));
      expect(err?.message).toBe(`Invalid S3 key: ${bad}`);
    });

    test(`generatePresignedPutUrls keeps its own wording: ${JSON.stringify(bad)}`, async () => {
      const err = await rejection(() =>
        generatePresignedPutUrls(options(), { prefix: "xx000001/objects", files: [bad] }),
      );
      // The upload routes map this exact wording to a 400.
      expect(err?.message).toBe(`Invalid file path: ${bad}`);
    });
  }

  test("a clean key still passes everywhere", async () => {
    const key = "nm000132/objects/SHA256E-s10--abcd.set";
    expect(buildPublicObjectUrl(options(), key)).toContain(key);
    expect(await generatePresignedGetUrl(options(), key)).toContain(key);
    const urls = await generatePresignedPutUrls(options(), {
      prefix: "xx000001/objects",
      files: ["sub-01/eeg/sub-01_task-rest_eeg.edf"],
    });
    expect(Object.keys(urls)).toEqual(["sub-01/eeg/sub-01_task-rest_eeg.edf"]);
  });

  test("names that are only unusual still sign, each to its own address", async () => {
    const files = [
      "sub 01/a b.edf",
      "sub-01/caf\u00e9+1.edf",
      "sub-01/\u{1f9e0}.edf",
      "a%20b.txt",
      "a:b.txt",
    ];
    const urls = await generatePresignedPutUrls(options(), { prefix: "xx000001/objects", files });
    expect(Object.keys(urls)).toEqual(files);
    const paths = files.map((f) => new URL(urls[f] as string).pathname);
    for (const path of paths) expect(path.startsWith("/xx000001/objects/")).toBe(true);
    expect(new Set(paths).size).toBe(files.length);
  });

  test("a twice-encoded # or ? is accepted: new URL does not decode it, so it stays one segment", async () => {
    for (const ok of ["nm000132/objects/a%2523b.set", "nm000132/objects/a%253Fb.set"]) {
      const url = new URL(buildPublicObjectUrl(options(), ok));
      expect(url.pathname).toBe(`/${ok}`);
      expect(url.hash).toBe("");
      expect(url.search).toBe("");
      expect(await generatePresignedGetUrl(options(), ok)).toContain(ok);
    }
  });

  test("a bare % (undecodable) is a labeled invalid-key error, not a URIError", async () => {
    const key = "nm000132/objects/100%.set";
    for (const run of [
      () => buildPublicObjectUrl(options(), key),
      () => generatePresignedGetUrl(options(), key),
      () => fetchS3Object(options(), key, { method: "HEAD" }),
    ]) {
      const err = await rejection(run);
      expect(err).not.toBeInstanceOf(URIError);
      expect(err?.message).toBe(`Invalid S3 key: ${key}`);
    }
    // The upload routes map exactly this wording to a 400.
    const put = await rejection(() =>
      generatePresignedPutUrls(options(), { prefix: "xx000001/objects", files: ["100%.txt"] }),
    );
    expect(put?.message).toBe("Invalid file path: 100%.txt");
  });

  test("the existing rejections are unchanged", async () => {
    for (const bad of ["../etc/passwd", "/absolute", "a\\b", "x/..%2f..%2fetc"]) {
      const err = await rejection(() => buildPublicObjectUrl(options(), bad));
      expect(err?.message).toBe(`Invalid S3 key: ${bad}`);
    }
  });
});
