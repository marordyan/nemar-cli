/**
 * The recorded fact behind "content recovery has been attempted and has reported what it cannot
 * get" (ADR 0164, #2868): one row per OpenNeuro mirror, written by an APPLIED run of
 * `nemar admin rework annex content-recovery <id> --apply` and read by the import tree gate
 * (`treeGate` in `src/lib/import-finalize-gate.ts`), by the import-state callback and by the
 * approval's data gate (`backend/src/services/import-release.ts`). All three decide with
 * {@link recoveryCovers}, so there is one rule.
 *
 * Why only an applied run. The apply path calls a key `unrecoverable` only when the source
 * answered about the object (a parsed 403 or 404, a source of another length, no upstream object
 * of the key's size in a listing that was read); a probe that merely failed is `failed`. The dry
 * run's probe does not make that distinction (an unreadable probe, a timeout included, falls
 * through to `unrecoverable`), so a read-only report is never recorded: an infrastructure error
 * must not count as "the source does not have it".
 *
 * Why a digest and not the keys. A mirror can miss tens of thousands of keys, past what one D1
 * row holds. The digest is of the sorted set of keys the run reported `unrecoverable`
 * (`keySetDigest` in `src/lib/content-recovery-report.ts`), and the rule is EQUALITY with the set
 * of keys the bucket cannot back now. So a key recovery never reached (a `--limit` run), one whose
 * copy failed, and one that went missing after the report all refuse, and the remedy is the same:
 * run the recovery again.
 *
 * Why the tree is in it. A report is about one tree: the set of annexed keys the dataset named
 * when the recovery ran (`tree_keys`, `tree_digest`). It covers a gap only in a tree that names
 * exactly the same keys, so a report recorded for an earlier snapshot never covers a later
 * attempt's import of another one. Bound to the key set and not to a commit, because NEMAR's own
 * text commits (enrichment, CI files) move the head between the recovery and finalize without
 * changing a key; and not cleared at the start of an attempt, because the recovery needs the
 * repository an attempt's prepare created and the retry that follows it starts a new attempt.
 *
 * What a report is not. It is an administrator's recorded statement of what a recovery run found,
 * audited, and not proof that the run happened: the server cannot re-run it.
 */

import { isVersionTag } from "./contract/version.js";
import { KEY_SET_DIGEST_RE, type KeySet } from "./key-set-digest.js";

export { KEY_SET_DIGEST_RE, type KeySet, keySetDigestWeb } from "./key-set-digest.js";

/** An OpenNeuro mirror's id: `source = 'openneuro'` is the same set as the `on` band (ADR 0164). */
export const OPENNEURO_MIRROR_ID_RE = /^on\d{6}$/;

/** True for an OpenNeuro mirror's id. Every other dataset keeps the full tree gate. */
export function isOpenNeuroMirrorId(datasetId: string): boolean {
  return OPENNEURO_MIRROR_ID_RE.test(datasetId);
}

/** What an applied recovery run posts (`POST /admin/imports/:id/recovery-report`). */
export interface ContentRecoveryReportBody {
  /** Always true: a read-only run is not a recorded attempt (see the module comment). */
  applied: true;
  /** Annexed keys with no object of their declared size before the run. */
  missing: number;
  recovered: number;
  /**
   * How many of `recovered` rest on the key's size and a git-annex pin alone, with no hash or
   * checksum compared (#2900). Optional: a CLI before it sends none. The server checks it and
   * records it in the audit entry of the report; the stored row does not carry it.
   */
  recovered_size_only?: number;
  /** Keys the source answered about and will not, or cannot, serve. */
  unrecoverable: number;
  /** Keys whose copy or probe failed: not a verdict about the source. */
  failed: number;
  unrecoverable_bytes: number;
  /** Digest of the sorted set of unrecoverable keys. */
  unrecoverable_digest: string;
  /** How many distinct annexed keys the tree named when the recovery ran. */
  tree_keys: number;
  /** Digest of that whole set: the tree this report is about. */
  tree_digest: string;
  /** Release tag of the measured tree, if the recovery measured a tagged version. */
  version?: string;
}

/** The stored report, as `GET /admin/imports/:id/recovery-report` returns it. */
export interface ContentRecoveryReport
  extends Omit<ContentRecoveryReportBody, "applied" | "recovered_size_only" | "version"> {
  dataset_id: string;
  /** When the server recorded it (SQLite UTC, `YYYY-MM-DD HH:MM:SS`). */
  reported_at: string;
}

export interface ContentRecoveryReportResponse {
  report: ContentRecoveryReport | null;
}

/** The keys a tree names that the bucket cannot back. */
export type MissingKeySet = KeySet;

/**
 * Does the recorded recovery cover exactly these missing keys, in this tree? Yes only when a
 * report exists, it is about a tree of exactly these keys (`tree`: the same count and digest), and
 * the set it reported unrecoverable is this missing set (the same count and digest). No report, an
 * empty set, a report of another tree, or any difference is "no".
 */
export function recoveryCovers(
  report:
    | Pick<
        ContentRecoveryReport,
        "unrecoverable" | "unrecoverable_digest" | "tree_keys" | "tree_digest"
      >
    | null
    | undefined,
  missing: MissingKeySet,
  tree: KeySet,
): boolean {
  if (!report) return false;
  if (missing.count < 1 || report.unrecoverable !== missing.count) return false;
  if (!KEY_SET_DIGEST_RE.test(tree.digest) || report.tree_keys !== tree.count) return false;
  if (report.tree_digest !== tree.digest) return false;
  return KEY_SET_DIGEST_RE.test(missing.digest) && report.unrecoverable_digest === missing.digest;
}

/** Why a posted report is refused, or null. Counts are non-negative safe integers. */
export function validateRecoveryReportBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return "Body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (b.applied !== true) {
    return "applied must be true: only a run with --apply is a recorded recovery attempt";
  }
  if (b.version !== undefined && (typeof b.version !== "string" || !isVersionTag(b.version))) {
    return "version must be a canonical dataset version tag";
  }
  for (const field of [
    "missing",
    "recovered",
    "unrecoverable",
    "failed",
    "unrecoverable_bytes",
    "tree_keys",
  ] as const) {
    const v = b[field];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      return `${field} must be a non-negative integer`;
    }
  }
  if (b.recovered_size_only !== undefined) {
    const v = b.recovered_size_only;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      return "recovered_size_only must be a non-negative integer";
    }
    if (v > (b.recovered as number)) return "recovered_size_only cannot be more than recovered";
  }
  if (
    typeof b.unrecoverable_digest !== "string" ||
    !KEY_SET_DIGEST_RE.test(b.unrecoverable_digest)
  ) {
    return "unrecoverable_digest must be a SHA-256 in lower-case hex";
  }
  if (typeof b.tree_digest !== "string" || !KEY_SET_DIGEST_RE.test(b.tree_digest)) {
    return "tree_digest must be a SHA-256 in lower-case hex";
  }
  if ((b.missing as number) > (b.tree_keys as number)) {
    return "missing cannot be more than tree_keys";
  }
  const acted = (b.recovered as number) + (b.unrecoverable as number) + (b.failed as number);
  if (acted > (b.missing as number)) {
    return "recovered, unrecoverable and failed cannot add up to more than missing";
  }
  return null;
}
