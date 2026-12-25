/**
 * A keyed pseudonym for a value a log line must not carry in the clear (#1713).
 *
 * The rate limiter's observe-only warning used to log a plain SHA-256 of its key.
 * An IPv4 address hashed that way is recovered by hashing all 2^32 of them, so the
 * field kept nothing private, including for a forwarded visitor's `site:<address>` key. A log
 * line needs only to tell one caller from another, so it gets an HMAC-SHA-256 of the
 * value under a key nobody reading the log holds.
 *
 * The key is derived from `ENCRYPTION_KEY`, an existing Worker secret, with
 * HKDF-SHA-256 (RFC 5869: empty salt, info {@link LOG_PSEUDONYM_INFO}). No new secret
 * is needed, and the derivation keeps this use apart from the secret's others: it
 * also keys the emailed sign-in codes' HMAC, signs the ORCID state and pending-signup
 * tokens, and is the passphrase the stored AWS credentials are encrypted under. HKDF's
 * output is independent of the secret as far as anyone without it can tell, so a log
 * pseudonym is never a signature, a code hash or a key any of those uses would accept,
 * and nothing that computes one of them can be made to compute a pseudonym. The label
 * carries a version so a change of construction is a change of label.
 *
 * Stored session and device-sign-in address hashes use the same construction with
 * the separate `SESSION_IP_INFO` label. The label keeps a stored hash and a log
 * pseudonym for the same address distinct.
 *
 * The same value under the same secret gives the same pseudonym, so lines about one
 * caller can be put together, across deploys too for as long as the secret is
 * unchanged. Someone holding the secret can still enumerate addresses; the secret is
 * the boundary, as it is for the code hashes.
 *
 * With no secret there is no pseudonym. The log caller omits the field and the
 * storage callers write null. An unkeyed fallback would be reversible.
 */

/** The HKDF `info` label. Never shared with another use of the secret. */
export const LOG_PSEUDONYM_INFO = "nemar/log-pseudonym/v1";
/**
 * The HKDF `info` label for stored session and device-sign-in address hashes.
 * Never shared with another use of the secret.
 */
export const SESSION_IP_INFO = "nemar/session-ip/v1";

// One derived key per label per isolate. The secret is stable for a deploy.
// A failed derivation is forgotten so the next call tries again.
const cached = new Map<string, { secret: string; key: Promise<CryptoKey> }>();

function derivedKey(secret: string, info: string): Promise<CryptoKey> {
  const current = cached.get(info);
  if (current?.secret === secret) return current.key;
  const encoder = new TextEncoder();
  const key = crypto.subtle
    .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
    .then((base) =>
      crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(0),
          info: encoder.encode(info),
        },
        base,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign"],
      ),
    );
  const entry = { secret, key };
  cached.set(info, entry);
  key.catch(() => {
    if (cached.get(info) === entry) cached.delete(info);
  });
  return key;
}

/**
 * The pseudonym of `value` as 64 hex characters, or null when there is no secret to
 * key it with. Throws when the platform cannot derive or sign, like any other crypto
 * failure; the caller decides what that costs.
 */
export async function keyedPseudonym(
  secret: string | undefined,
  info: string,
  value: string,
): Promise<string | null> {
  if (!secret) return null;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await derivedKey(secret, info),
    new TextEncoder().encode(value),
  );
  const bytes = new Uint8Array(signature);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] as number).toString(16).padStart(2, "0");
  return out;
}

/** The keyed log pseudonym of `value`, or null without a secret. */
export function logPseudonym(secret: string | undefined, value: string): Promise<string | null> {
  return keyedPseudonym(secret, LOG_PSEUDONYM_INFO, value);
}
