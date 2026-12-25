/** Dependency-free key-set digest shared by the recovery contract and CI scanner. */

/** A key-set digest: SHA-256, lower-case hex. */
export const KEY_SET_DIGEST_RE = /^[0-9a-f]{64}$/;

/** A set of annex keys by count and digest: the keys the bucket cannot back, or a whole tree's. */
export interface KeySet {
  count: number;
  digest: string;
}

/**
 * The digest of a set of annex keys, with Web Crypto (the Worker's side; the CLI's synchronous
 * `keySetDigest` in `src/lib/content-recovery-report.ts` gives the same text, pinned by a test):
 * SHA-256 over the distinct keys, sorted by code unit, each followed by a newline.
 */
export async function keySetDigestWeb(keys: Iterable<string>): Promise<string> {
  const text = [...new Set(keys)]
    .sort()
    .map((key) => `${key}\n`)
    .join("");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
