/**
 * Email-code auth helpers for the web dashboard (#569).
 *
 * - generateAuthCode(): 6-digit code via rejection-sampled
 *   crypto.getRandomValues. No Math.random; rejection sampling avoids
 *   the modulo bias that would otherwise concentrate codes in the low
 *   range (256^4 = 4_294_967_296 is not a clean multiple of 1_000_000).
 * - hashAuthCode(): HMAC-SHA256 keyed with ENCRYPTION_KEY. Keying with
 *   an out-of-band secret means an exfiltrated DB alone cannot brute
 *   the 1M-combo space; a stolen DB plus the worker secret is required.
 *   Compare the result with lib/constant-time.ts's timingSafeEqual, not
 *   `===` — a hash equality check is exactly the kind of secret compare
 *   a timing oracle can defeat.
 * - maskEmail(): "y***@ieee.org" formatting for the
 *   /auth/code/request response. The masking matches the issue spec
 *   exactly; we never leak whether the email already existed.
 */

import { SQL_EXPIRES_IN_SECONDS } from "../lib/sql-time";
import type { Bindings } from "../types/bindings";

/** How long an emailed 6-digit code stays redeemable. */
export const CODE_TTL_MINUTES = 10;
/** Wrong guesses before a code is burned. */
export const MAX_CODE_ATTEMPTS = 5;
/** Per-email issue caps, enforced inline by the INSERT statements below. */
export const PER_MINUTE_LIMIT = 1;
export const PER_HOUR_LIMIT = 5;

/**
 * What an account-bound code was issued for (`auth_codes.purpose`, migration
 * 0192). A code is valid only for its purpose: the lookup below matches on it,
 * so one flow cannot redeem the other's code.
 *
 *   - `email_verify`: a web account proving its OWN address (ADR 0040 phase
 *     2), issued by /email/verify/request or an ORCID sign-up, redeemed only by
 *     /email/verify.
 *   - `email_change`: the self-service email change (#911), issued by
 *     /email/change/request for the address to move to, redeemed only by
 *     /email/change/verify.
 *
 * Sign-in codes carry no purpose and no `user_id`; they stay separated by
 * `user_id IS NULL` (SIGNIN_CODE_LOOKUP_SQL in routes/auth-web.ts).
 */
export type UserBoundCodePurpose = "email_verify" | "email_change";
export const EMAIL_VERIFY_PURPOSE: UserBoundCodePurpose = "email_verify";
export const EMAIL_CHANGE_PURPOSE: UserBoundCodePurpose = "email_change";

/**
 * Atomic rate-limited INSERT for a code BOUND TO AN ACCOUNT (`user_id`, added
 * by migration 0066) and to its purpose (`purpose`, 0192). Both account-bound
 * flows use it, the email change and the email verification.
 *
 * The purpose is what keeps them apart. The address alone does not: a change
 * code is never for the address the account holds when it is issued, and a
 * verification code always is, but the account's address moves. A
 * verification code for address A, issued before the account moved to B, is
 * for an address the account no longer holds, which is exactly what a change
 * code looks like (#2913).
 *
 * SELECT-then-INSERT had a race window where two concurrent requests both
 * passed the gate before either wrote a row; `INSERT … SELECT … WHERE (count
 * subquery) < limit` is a single statement, and under SQLite's serialised
 * write semantics only one of two concurrent requests can satisfy the WHERE
 * — the other's `changes()` returns 0.
 *
 * The first two guards throttle repeats to ONE address; the third caps one
 * ACCOUNT's requests per hour across all addresses, so a single session
 * cannot cycle distinct targets to spray codes faster than the per-IP floor.
 *
 * The buckets count codes of every purpose: they throttle mail to an address
 * and requests by an account, whichever flow asks.
 *
 * Binds: email, code_hash, ttl_seconds, user_id, purpose, email,
 * PER_MINUTE_LIMIT, email, PER_HOUR_LIMIT, user_id, PER_HOUR_LIMIT. Exported
 * so the rate-bucket and code-binding tests run the production SQL, not a
 * copy.
 */
export const USER_BOUND_CODE_INSERT_SQL = `INSERT INTO auth_codes (email, code_hash, expires_at, user_id, purpose)
           SELECT ?, ?, ${SQL_EXPIRES_IN_SECONDS}, ?, ?
           WHERE (SELECT COUNT(*) FROM auth_codes
                   WHERE email = ?
                     AND created_at > datetime('now','-1 minute')) < ?
             AND (SELECT COUNT(*) FROM auth_codes
                   WHERE email = ?
                     AND created_at > datetime('now','-1 hour')) < ?
             AND (SELECT COUNT(*) FROM auth_codes
                   WHERE user_id = ?
                     AND created_at > datetime('now','-1 hour')) < ?`;

/** The account-bound code lookup: `user_id` = the redeeming session's user
 *  (0066), so the code must have been requested by the SAME account, and
 *  `purpose` = the redeeming flow's (0192), so it must have been requested FOR
 *  this flow. A code read from a shared inbox by a different signed-in user
 *  finds no row here, nor does a verification code presented to the change
 *  route or a change code presented to the verify route. A code written before
 *  0192 has a NULL purpose and is refused by both flows until it expires.
 *  Binds: email, user_id, purpose. */
export const USER_BOUND_CODE_LOOKUP_SQL = `SELECT id, code_hash, attempts FROM auth_codes
            WHERE email = ? AND user_id = ? AND purpose = ?
              AND used_at IS NULL AND expires_at > datetime('now')
            ORDER BY created_at DESC LIMIT 1`;

const CODE_DIGITS = 6;
const CODE_MAX_EXCLUSIVE = 1_000_000;
// Reject draws above this ceiling so the remainder modulo 1e6 is uniform.
// floor(2^32 / 1e6) * 1e6 = 4_294_000_000.
const REJECT_CEIL = 4_294_000_000;

/**
 * Generate a cryptographically uniform 6-digit code as a zero-padded
 * string. Pulls fresh randomness in a loop until we land below the
 * rejection ceiling — expected iterations < 1.01, so the loop is
 * effectively single-pass.
 */
export function generateAuthCode(): string {
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const draw = buf[0];
    if (draw < REJECT_CEIL) {
      return (draw % CODE_MAX_EXCLUSIVE).toString().padStart(CODE_DIGITS, "0");
    }
  }
}

// One CryptoKey per worker isolate. Importing the HMAC key on every
// request is wasteful (a few hundred microseconds each), and the key
// itself is immutable for the lifetime of the deploy.
let cachedHmacKey: Promise<CryptoKey> | null = null;
let cachedHmacKeySecret: string | null = null;

async function getHmacKey(secret: string): Promise<CryptoKey> {
  if (cachedHmacKey && cachedHmacKeySecret === secret) {
    return cachedHmacKey;
  }
  cachedHmacKeySecret = secret;
  cachedHmacKey = crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return cachedHmacKey;
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * HMAC-SHA256 the code with ENCRYPTION_KEY. Returns hex.
 * Throws if ENCRYPTION_KEY is unset — the route handler catches and
 * returns 500 generically. We do not silently fall back to unkeyed
 * SHA-256 because that would weaken the at-rest guarantees without any
 * signal to the operator.
 */
export async function hashAuthCode(code: string, env: Bindings): Promise<string> {
  const secret = env.ENCRYPTION_KEY;
  if (!secret) {
    throw new Error(
      "ENCRYPTION_KEY is unset; cannot HMAC the auth code. Set the worker secret before running the passwordless auth flow.",
    );
  }
  const key = await getHmacKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(code));
  return bytesToHex(signature);
}

/**
 * Mask the local-part of an email so the response can echo it back
 * without leaking whether it's a previously-seen address. Format is
 * `first char + '*' * (length-1) + domain`.
 *   "yahya@ieee.org"        -> "y****@ieee.org"
 *   "y@ieee.org"            -> "*@ieee.org"
 *   "ab@ieee.org"           -> "a*@ieee.org"
 * The domain is preserved verbatim — most users navigate by it, and
 * the spec's example implies the domain is visible.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return email; // no local part or no @; return as-is
  const local = email.slice(0, at);
  const domain = email.slice(at);
  if (local.length === 1) return `*${domain}`;
  return `${local[0]}${"*".repeat(Math.max(1, local.length - 1))}${domain}`;
}

/**
 * Shared web-QA account for staging (#1008). A normal member-role user
 * seeded by scripts/seed-dev-db.sql, used to exercise upload and other
 * researcher flows on test.nemar.org before promoting dev to main.
 */
export const NONPROD_TEST_ACCOUNT = "test@nemar.org";

/**
 * Non-production sign-in allowlist (#1008). The dev/staging D1 is a
 * partial production mirror with real user emails, and non-production
 * `/auth/code/request` responses echo `dev_code`; without this gate
 * anyone who knows a mirrored address could sign in as that user on
 * staging. Codes are only issued for admins/owners (delivered by real
 * email) and the synthetic accounts. Callers must apply this in
 * non-production environments only — production keeps the #595
 * behavior for every registered user.
 */
export function nonProdCodeRequestAllowed(role: string | null, email: string): boolean {
  if (role === "admin" || role === "owner") return true;
  return nonProdCodeEchoAllowed(email);
}

/**
 * Whether `dev_code` may be echoed in the response (#1008). Synthetic
 * accounts only: the shared QA account and the `@nemar.test` fixtures
 * the live test suite seeds. Never echo for admins/owners — the echo
 * is readable by whoever sent the request, so echoing a real account's
 * code would let anyone sign in as that account.
 */
export function nonProdCodeEchoAllowed(email: string): boolean {
  return email === NONPROD_TEST_ACCOUNT || email.endsWith("@nemar.test");
}
