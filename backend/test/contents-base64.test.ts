/**
 * `base64OfBytes` (services/github/contents.ts) builds the Contents API's base64 32 KiB at a time
 * (#3300). The output must be byte-identical to what the per-byte encoding it replaced produced,
 * on every byte value and across chunk boundaries, on a body of several megabytes.
 */

import { describe, expect, test } from "bun:test";
import { base64OfBytes } from "../src/services/github/contents";

/** The encoding createOrUpdateFile used before #3300, one string per byte. */
const perByte = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

/** Deterministic bytes covering every value, `n` long. */
function bytesOf(n: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = 0x9e3779b9;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = (x >>> 0) & 0xff;
  }
  for (let v = 0; v < 256 && v < n; v++) out[v] = v;
  return out;
}

describe("base64OfBytes", () => {
  test("is byte-identical to the per-byte encoding on a body of several megabytes", () => {
    // Not a multiple of the 32 KiB chunk, nor of 3, so both edges are crossed.
    const bytes = bytesOf(3 * 1024 * 1024 + 12_345);
    expect(base64OfBytes(bytes)).toBe(perByte(bytes));
  });

  test("is identical at and around the chunk boundary, and on the empty body", () => {
    for (const n of [0, 1, 2, 3, 0x7fff, 0x8000, 0x8001, 0x10000, 0x10001]) {
      const bytes = bytesOf(n);
      expect({ n, encoded: base64OfBytes(bytes) }).toEqual({ n, encoded: perByte(bytes) });
    }
  });

  test("encodes a report's UTF-8 as the Contents API reads it back", () => {
    const text = JSON.stringify({ path: "sub-01/ses-é/eeg/a 😀.edf" }, null, 2);
    const encoded = base64OfBytes(new TextEncoder().encode(text));
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)),
    );
    expect(decoded).toBe(text);
  });
});
