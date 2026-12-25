/**
 * The administrator's rewrite of the bucket policy's derivative carve-outs: wire contract
 * (ADR 0145, amendment of 2026-12-10).
 *
 * The public S3 bucket is public by default, and its policy keeps the derivative folder
 * (`<id>/nemar-derivatives/`) of every public dataset whose license tier is `noderiv` or `unknown`
 * private. Every policy write rebuilds those entries from D1; `POST /admin/storage/policy/rewrite`
 * rebuilds them on demand, and with `dry_run` says what it would change and writes nothing. When the
 * exact entries do not fit beside the dataset carve-outs, one closed entry keeps every derivative
 * folder private in their place (`closed`).
 *
 * Kept out of ./index.ts on purpose, like ./iam-cleanup.ts: this is an operator surface.
 *
 * Zero deps beyond zod (extraction-ready for @nemar/contract).
 */

import { z } from "zod";

/** The audit action of a rewrite that wrote the policy (counts only). */
export const STORAGE_POLICY_REWRITE_AUDIT_ACTION = "storage.policy.rewrite";

/**
 * The body of `POST /admin/storage/policy/rewrite`: nothing, or `dry_run`. Not strict, like every
 * schema here (an old CLI must not break when the API adds a field); the route itself refuses a key
 * it does not know (`STORAGE_POLICY_REWRITE_KEYS`), so a misspelled `dry_run` never runs a write.
 */
export const storagePolicyRewriteRequestSchema = z.object({ dry_run: z.boolean().optional() });

/** The only keys the route accepts in a rewrite's body. */
export const STORAGE_POLICY_REWRITE_KEYS: readonly string[] = ["dry_run"];
export type StoragePolicyRewriteRequest = z.infer<typeof storagePolicyRewriteRequestSchema>;

/** The answer of `POST /admin/storage/policy/rewrite`. */
export const storagePolicyRewriteResponseSchema = z.object({
  dry_run: z.boolean(),
  /** The bucket whose policy was read (and written, unless a dry run). */
  bucket: z.string(),
  /** Dataset ids whose derivative entry the rewrite adds, sorted. */
  added: z.array(z.string()),
  /** Dataset ids whose derivative entry the rewrite removes, sorted. */
  removed: z.array(z.string()),
  /** Exact derivative entries the policy holds after the rewrite (0 when closed). */
  entries: z.number().int().nonnegative(),
  /**
   * Whether the policy after the rewrite carries the ONE closed entry (every derivative folder
   * private) in place of the exact ones, because they did not fit beside the dataset carve-outs.
   */
  closed: z.boolean(),
  /**
   * Whether the rewrite adds the static entry that keeps all of `prepublish/` private (ADR 0194),
   * because the live policy lacks it. Absent from a Worker older than that entry.
   */
  adds_prepublish: z.boolean().optional(),
  /** The live policy's size in bytes (a bucket with no policy is refused, `no_bucket_policy`). */
  bytes_before: z.number().int().nonnegative(),
  /** The size in bytes of the policy the rewrite writes, or would write. */
  bytes_after: z.number().int().nonnegative(),
  /** AWS's cap on a bucket policy, in bytes. */
  cap_bytes: z.number().int().positive(),
  /** Whether the rewritten policy fits under the cap. */
  fits: z.boolean(),
  /** Whether the policy was written: never on a dry run, nor when the entries were already current. */
  written: z.boolean(),
  /**
   * Whether the `storage.policy.rewrite` audit row was written: null when no policy was written,
   * false when the policy was written and the audit row could not be (the Worker logged it).
   */
  audit_written: z.boolean().nullable(),
});
export type StoragePolicyRewriteResponse = z.infer<typeof storagePolicyRewriteResponseSchema>;
