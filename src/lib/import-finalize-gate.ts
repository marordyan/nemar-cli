/**
 * The publish gate of an import's finalize, as three functions: the copied objects are verified at
 * their declared sizes (#967), every annexed key the TREE names must have an object (#1396; an
 * OpenNeuro mirror passes with the keys content recovery reported unrecoverable, ADR 0164), and
 * the tree's keys are registered at `nemar-s3` and proven from the location log (#1392).
 * `finalizeImport` calls them and owns its exits; an upstream re-pull's register step (ADR 0111)
 * calls the same three, so the two paths cannot drift.
 *
 * Each returns the line finalize prints, word for word as it printed it before these were
 * extracted: the Worker classifies the failures by their markers (`[nemar-data-unavailable]`) and
 * files the import-failure tracker from the text.
 */

import {
  type ContentRecoveryReport,
  type MissingKeySet,
  isOpenNeuroMirrorId,
  recoveryCovers,
} from "../../shared/content-recovery-report.js";
import { objectsPrefix, publicStorageRoot } from "../../shared/storage-location.js";
import { keySetDigest } from "./content-recovery-report.js";
import { batchSetKeysPresent } from "./git-annex/transfer.js";
import {
  type ImportManifestItem,
  annexKeyDeclaredSize,
  dataAvailability,
  isKeyPresentAtDeclaredSize,
  isLocallyUploaded,
  keysWithoutObjects,
} from "./s3-server-copy.js";

/**
 * Marker for "NEMAR's bucket cannot back this dataset's data keys" (#1396).
 *
 * Deliberately NOT the upstream marker. At this point we know one thing: the
 * tree names keys the bucket has no object for. We do NOT know whether the
 * content is gone at source or whether our copy phase simply did not finish,
 * and filing the first without measuring it is the mistake ADR 0064 exists to
 * correct -- nine datasets were filed `upstream_403` that way and six of them
 * were fetchable the whole time.
 *
 * So this marker claims only the shortfall, and carries the availability figure
 * so the tracking issue can be triaged by severity rather than by guess: one key
 * of 65,063 and 935 of 935 are the same sentence without it. `nemar admin rework
 * annex content-recovery <id>` is the command that turns it into a verdict
 * about upstream.
 */
export const DATA_AVAILABILITY_MARKER = "[nemar-data-unavailable]";

export interface ManifestVerification {
  /** Items with no object, or an object that is not their declared size. */
  missing: ImportManifestItem[];
  /** Of those, items the manifest claims as NEMAR's (`origin: "local"`). */
  missingLocal: number;
  /** Of those, items the copy phase copies from upstream. */
  missingUpstream: number;
  /** The failure line, or null when every item is present at its declared size. */
  message: string | null;
}

/**
 * Every manifest item must have its object at its declared size: a key that merely exists but is
 * 0 bytes or truncated (a corrupt leftover from a failed copy, #967) counts as missing, the same
 * as a key that is absent. `existing` is the destination prefix's listing, key -> size.
 */
export function verifyManifestObjects(
  items: readonly ImportManifestItem[],
  existing: Map<string, number>,
  heldByNemar?: ReadonlySet<string>,
): ManifestVerification {
  const missing = items.filter((it) => !isKeyPresentAtDeclaredSize(it.key, existing));
  // Split the remedy by where the bytes were supposed to come from. The copy
  // phase skips locally-uploaded keys by design, so telling an operator to
  // re-run it for one of those sends them round a loop that cannot converge:
  // only a prepare run, which holds the clone, can upload them (#1159).
  const local = missing.filter(isLocallyUploaded);
  const missingLocal = local.length;
  const missingUpstream = missing.length - missingLocal;
  if (missing.length === 0) return { missing, missingLocal, missingUpstream, message: null };
  const missingLocalNeverHeld = heldByNemar
    ? local.filter((it) => !heldByNemar.has(it.key)).length
    : 0;
  const missingLocalHeld = missingLocal - missingLocalNeverHeld;
  const remedy = [
    missingUpstream > 0
      ? `${missingUpstream} copied from upstream: re-run the copy phase (a shard likely failed or was cancelled)`
      : null,
    missingLocalHeld > 0
      ? heldByNemar
        ? `${missingLocalHeld} recorded at nemar-s3: NEMAR uploaded or copied it and the bucket no longer holds it: re-run PREPARE, not copy`
        : `${missingLocalHeld} uploaded by prepare from the clone: re-run PREPARE, not copy -- the copy phase skips these keys by design and their content exists only in a clone`
      : null,
    missingLocalNeverHeld > 0
      ? `${missingLocalNeverHeld} carried into the manifest by an earlier prepare, but neither NEMAR nor any upstream URL ever held it: no source ever served it; re-run prepare with this release, which no longer claims it, then content recovery decides it`
      : null,
  ]
    .filter(Boolean)
    .join("; ");
  return {
    missing,
    missingLocal,
    missingUpstream,
    message: `${missing.length} of ${items.length} objects missing or wrong size at the destination. ${remedy}.`,
  };
}

export type TreeGate =
  | {
      ok: true;
      /**
       * Tree keys with no object of their declared size, which the gate let through: empty unless
       * the dataset is an OpenNeuro mirror whose recorded content recovery reported exactly these
       * unrecoverable (ADR 0164). They are NOT registered, and the caller records them.
       */
      unbacked: string[];
      /** The share of the tree's data keys the bucket backs, 0 to 1 (ADR 0064's measure). */
      available: number;
      unsized: string[];
      message: string;
    }
  | { ok: false; unbacked: string[]; available: number; message: string };

/** A set of annex keys by count and digest: the missing keys of a check, or the whole tree's. */
export function missingKeySetOf(keys: Iterable<string>): MissingKeySet {
  const distinct = new Set(keys);
  return { count: distinct.size, digest: keySetDigest(distinct) };
}

/**
 * Every annexed key the tree names must have an object (#1396), except the keys of an OpenNeuro
 * mirror that content recovery reported unrecoverable (ADR 0164).
 *
 * The manifest is what the copy phase BELIEVED it transferred, and the verify
 * step only asks whether those items landed. A copy phase that built a
 * partial manifest passes it while the tree references keys nothing ever
 * moved: sixteen datasets finalized that way, 12,039 keys with no object in
 * the bucket, and the location log then told every clone NEMAR had them.
 * So the gate is the TREE against the bucket, not the manifest
 * against the bucket, which is ADR 0061's "a dataset with any annexed key
 * the bucket cannot account for is reported and skipped" applied at the one
 * place that can still stop a DOI being minted.
 *
 * **The bar is every key, not ADR 0064's 90%, and the two are not in
 * conflict because they answer different questions.** 0064 decides whether
 * an ALREADY IMPORTED dataset that is not a mirror stays listed when the
 * missing content is gone from its source. Here a key with no object means,
 * until something says otherwise, that OUR copy did not finish, which is
 * retryable, so the answer is re-run the copy rather than mint a DOI over a
 * hole. Importing to 91% and calling it listable is how #1396 happened.
 *
 * **What says otherwise, for an OpenNeuro mirror only (ADR 0164):** `recovery`, the dataset's
 * recorded content-recovery report. A mirror stays listed whatever share of its data keys is
 * available, 0% included, once content recovery has been attempted and has reported what it
 * cannot get. That is decided from the record, never from an error text: the keys the bucket
 * cannot back must be EXACTLY the set an applied recovery run reported unrecoverable
 * (`recoveryCovers`), in a run that measured a tree of exactly these keys. A mirror with no
 * report, a report of another set (a key recovery never reached, one whose copy failed, one that
 * went missing since), a report of another tree (an earlier snapshot's), and every dataset that is
 * not a mirror, are refused as before. A passed gap is returned in `unbacked`: the caller registers only
 * the keys that have an object and records the availability.
 *
 * `existing` is the listing of `s3://<bucket>/<datasetId>/objects/`; `manifestItems` is how many
 * items the manifest accounted for, which the failure line reports. An upstream re-pull's register
 * step passes no `recovery` and so keeps the full gate: its registration and its N.0.1 replay
 * require every key (ADR 0111), which ADR 0164 does not change.
 */
export function treeGate(
  treeKeys: ReadonlySet<string>,
  existing: Map<string, number>,
  at: { bucket: string; datasetId: string; manifestItems: number },
  recovery?: ContentRecoveryReport | null,
): TreeGate {
  const unbacked = keysWithoutObjects(treeKeys, existing);
  const unbackedSet = new Set(unbacked);
  // A key whose name declares no size is accepted on its name alone, because
  // there is no declared length to check it against (`git:` keys, and a
  // `URL--` key from `addurl --relaxed`). That is #967's hole surviving inside
  // #1396's fix, so it is counted and said out loud rather than folded into
  // the reassuring total.
  const unsized = [...treeKeys].filter(
    (key) => !unbackedSet.has(key) && annexKeyDeclaredSize(key) === null,
  );
  if (unbacked.length > 0) {
    // The ratio, not just the count, because the tracking issue filed from
    // this failure is triaged by severity: one key missing of 65,063 and 935
    // of 935 are the same sentence without it. Both denominators here are
    // DISTINCT KEYS, which is what `treeKeys` holds. Computed by the one
    // function that owns ADR 0064's measure, never inline here, so the zero-key
    // case cannot drift between the two. Data only, which is what `treeKeys`
    // already is: metadata is never annexed (ADR 0015).
    const available = dataAvailability({ annexed: [...treeKeys], missingContent: unbacked });
    const percent = `${(available * 100).toFixed(1)}%`;
    const mirror = isOpenNeuroMirrorId(at.datasetId);
    if (mirror && recoveryCovers(recovery, missingKeySetOf(unbacked), missingKeySetOf(treeKeys))) {
      const present = treeKeys.size - unbacked.length;
      return {
        ok: true,
        unbacked,
        available,
        unsized,
        message: [
          `${percent} of data keys available: ${unbacked.length} of ${treeKeys.size} annexed key(s) have no object in s3://${at.bucket}/${objectsPrefix(publicStorageRoot(at.datasetId))},`,
          `and the content recovery recorded on ${recovery?.reported_at} UTC reported exactly those unrecoverable from the source (ADR 0164).`,
          present === 0
            ? "No data is available from the source: no key is registered, and the dataset is listed as such."
            : `Registering the ${present} key(s) that have an object; the missing ones are not registered.`,
          ...(unsized.length === 0
            ? []
            : [`${unsized.length} declare no size and were checked by name only.`]),
        ].join(" "),
      };
    }
    const mirrorRule = !mirror
      ? "Every annexed key must have an object before a dataset registers."
      : recovery
        ? `The content recovery recorded on ${recovery.reported_at} UTC reported ${recovery.unrecoverable} key(s) unrecoverable in a tree of ${recovery.tree_keys}, which is not this set of ${unbacked.length} in this tree of ${treeKeys.size}: an OpenNeuro mirror registers with missing keys only when they are exactly the keys an applied recovery run of this tree reported unrecoverable (ADR 0164).`
        : "No content recovery is recorded for it: an OpenNeuro mirror registers with missing keys only after an applied recovery run has reported them unrecoverable (ADR 0164).";
    return {
      ok: false,
      unbacked,
      available,
      message: [
        `${DATA_AVAILABILITY_MARKER} ${percent} of data keys available.`,
        `${unbacked.length} of ${treeKeys.size} annexed key(s) in the tree have no object in s3://${at.bucket}/${objectsPrefix(publicStorageRoot(at.datasetId))}`,
        `(e.g. ${unbacked.slice(0, 3).join(", ")}).`,
        `The manifest accounted for ${at.manifestItems}.`,
        "Refusing to register: those keys would be advertised as NEMAR content that no clone can fetch.",
        mirrorRule,
        "Re-run the copy phase, or prepare if the content exists only in a clone.",
        "If the copy phase cannot get them, check whether OpenNeuro still serves them before assuming a NEMAR bug:",
        `\`nemar admin rework annex content-recovery ${at.datasetId} --apply\` copies what any recorded source still serves, and records, per key, what none does.`,
      ].join(" "),
    };
  }
  return {
    ok: true,
    unbacked: [],
    available: 1,
    unsized,
    message:
      unsized.length === 0
        ? `Every one of ${treeKeys.size} annexed key(s) has an object of its declared size`
        : `Every one of ${treeKeys.size} annexed key(s) has an object; ${unsized.length} declare no size and were checked by name only`,
  };
}

/**
 * May finalize go on with manifest items that are not in the bucket (ADR 0164)? Only when the
 * tree gate passed a mirror's gap and every missing item is one of the keys that gap holds, so
 * each was reported unrecoverable by content recovery, and none is an item prepare uploaded from
 * its clone (`origin: "local"`): that content never was upstream's to refuse, so its absence is
 * NEMAR's own failed upload and a recovery report says nothing about it.
 */
export function manifestGapCovered(verified: ManifestVerification, gate: TreeGate): boolean {
  if (verified.missing.length === 0) return true;
  if (!gate.ok || verified.missingLocal > 0) return false;
  const passed = new Set(gate.unbacked);
  return verified.missing.every((item) => passed.has(item.key));
}

/**
 * Register the tree's keys at the `nemar-s3` remote `uuid`, proven from the location log.
 *
 * The TREE's keys, the same set the gate just proved, not the manifest's. A tree key with an
 * object but no manifest entry passed the gate and was then published unregistered: present in
 * the bucket and invisible to every clone. Registration is the mechanism by which clones know a
 * blob is in S3, so a failure leaves the data present but uncloneable, and the caller stops.
 */
export async function registerTreeKeys(
  datasetPath: string,
  keys: readonly string[],
  uuid: string,
): Promise<{ ok: true; registered: number; message: string } | { ok: false; message: string }> {
  const regResult = await batchSetKeysPresent(datasetPath, [...keys], uuid);
  if (regResult.failed > 0) {
    return {
      ok: false,
      message: `${regResult.failed} of ${keys.length} git-annex key registrations are not in the location log (e.g. ${regResult.missing.slice(0, 3).join(", ")}). Aborting before publish — those blobs would be unfindable for clones. Re-run finalize to retry.`,
    };
  }
  return {
    ok: true,
    registered: regResult.success,
    message: `Registered ${regResult.success} files in git-annex`,
  };
}
