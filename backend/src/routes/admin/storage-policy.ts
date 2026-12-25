/**
 * The administrator's rewrite of the bucket policy's derivative carve-outs (ADR 0145, amendment of
 * 2026-12-10):
 *
 *   POST /admin/storage/policy/rewrite   admin   `{}` or `{"dry_run": true}`
 *
 * The public S3 bucket keeps the derivative folder of every public dataset whose license tier is
 * `noderiv` or `unknown` private, with one `<id>/nemar-derivatives/*` entry each. Every policy write
 * rebuilds them from D1; this route rebuilds them on demand and answers what it added and removed and
 * the policy's size before and after. A dry run reads the policy and D1 and writes nothing. The private
 * set is kept as it is. When the exact entries do not fit beside the dataset carve-outs, one closed entry
 * keeps every derivative folder private in their place (`closed`, logged and alerted); only a policy whose
 * dataset carve-outs and closed entry pass AWS's cap is refused (`policy_full`, 503) with the full alert,
 * and nothing is written. A bucket with no policy is refused (`no_bucket_policy`, 409): a rewrite never
 * creates one. A write is audited as counts only (`storage.policy.rewrite`); an audit row that cannot be
 * written is logged, and the answer still says the policy was written (`audit_written: false`).
 *
 * Mounted on the admin router, so it sits behind its authentication, its admin check and its
 * cookie-origin guard. Nothing here mails anyone but the existing storage alerts, and nothing calls
 * GitHub.
 */

import {
  STORAGE_POLICY_REWRITE_AUDIT_ACTION,
  STORAGE_POLICY_REWRITE_KEYS,
  type StoragePolicyRewriteResponse,
  storagePolicyRewriteRequestSchema,
} from "../../../../shared/contract/storage-policy.js";
import { auditLogStatement } from "../../db/audit-log.js";
import { MAX_BUCKET_POLICY_BYTES } from "../../services/bucket-policy.js";
import {
  BucketPolicyFullError,
  NoBucketPolicyError,
  rewriteDerivativeCarveOuts,
} from "../../services/s3.js";
import {
  alertIfPolicyFull,
  notifyIfPolicyNearCap,
  policyWriteContext,
} from "../../services/storage-policy-alert.js";
import { type AdminRouter, getS3Config } from "./shared.js";

export function registerStoragePolicyRoutes(admin: AdminRouter): void {
  admin.post("/storage/policy/rewrite", async (c) => {
    // An EMPTY body is a rewrite; any other body is checked, and one that is not JSON is refused.
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        return c.json({ error: "The request body is not JSON.", code: "invalid_body" }, 400);
      }
    }
    // The contract's schema is not strict (old-CLI compatibility), so an unknown
    // key is refused here: a misspelled `dry_run` must never run a real write.
    const unknownKey =
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      Object.keys(raw).some((k) => !STORAGE_POLICY_REWRITE_KEYS.includes(k));
    const body = storagePolicyRewriteRequestSchema.safeParse(raw);
    if (unknownKey || !body.success) {
      return c.json(
        { error: 'The request body may hold only "dry_run", a boolean.', code: "invalid_body" },
        400,
      );
    }
    const dryRun = body.data.dry_run === true;
    const s3 = getS3Config(c.env);
    try {
      const result = await rewriteDerivativeCarveOuts(s3, policyWriteContext(c.env), { dryRun });
      const answer: StoragePolicyRewriteResponse = {
        dry_run: dryRun,
        bucket: s3.bucket,
        added: result.added,
        removed: result.removed,
        entries: result.entries,
        closed: result.closed,
        adds_prepublish: result.addsPrepublish,
        bytes_before: result.bytesBefore,
        bytes_after: result.bytesAfter,
        cap_bytes: MAX_BUCKET_POLICY_BYTES,
        fits: result.fits,
        written: result.written,
        audit_written: null,
      };
      if (result.written) {
        // Counts only: how many entries changed and the sizes, never an id.
        const counts = {
          added: result.added.length,
          removed: result.removed.length,
          entries: result.entries,
          closed: result.closed,
          adds_prepublish: result.addsPrepublish,
          bytes_before: result.bytesBefore,
          bytes_after: result.bytesAfter,
        };
        // The policy IS written at this point: a failed audit row must not turn
        // that into an error answer, so it is logged and said, not thrown.
        try {
          await auditLogStatement(c.env.DB, {
            userId: c.get("user").id,
            action: STORAGE_POLICY_REWRITE_AUDIT_ACTION,
            resourceType: "bucket_policy",
            resourceId: s3.bucket,
            details: JSON.stringify(counts),
          }).run();
          answer.audit_written = true;
        } catch (auditErr) {
          console.error(
            `[admin/storage] audit write failed after a policy write: bucket ${s3.bucket} ${JSON.stringify(counts)}:`,
            auditErr instanceof Error ? auditErr.message : String(auditErr),
          );
          answer.audit_written = false;
        }
        await notifyIfPolicyNearCap(c.env, result.bytesAfter);
      }
      return c.json(answer);
    } catch (err) {
      if (err instanceof NoBucketPolicyError) {
        return c.json({ error: err.message, code: "no_bucket_policy" }, 409);
      }
      if (err instanceof BucketPolicyFullError) {
        await alertIfPolicyFull(c.env, err);
        return c.json(
          {
            error: `The dataset carve-outs with the closed derivative entry would make the bucket policy ${err.bytes} of ${MAX_BUCKET_POLICY_BYTES} bytes, so nothing was written; free space in the bucket policy first.`,
            code: "policy_full",
            bytes_after: err.bytes,
            cap_bytes: MAX_BUCKET_POLICY_BYTES,
          },
          503,
        );
      }
      console.error(
        "[admin/storage] policy rewrite failed:",
        err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      );
      return c.json(
        { error: "The bucket policy could not be read or written.", code: "internal" },
        500,
      );
    }
  });
}
