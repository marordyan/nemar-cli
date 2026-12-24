/**
 * Pure bucket-policy algebra for the public-by-default (deny-list) access model.
 *
 * History: the bucket used an *allow-list* policy that appended one
 * `Allow Principal:* s3:GetObject arn:.../<id>/*` statement per *published*
 * dataset. That hit AWS's hard 20,480-byte bucket-policy cap once ~149
 * datasets were public, blocking all further publishing (see #673).
 *
 * New model: the bucket is public-by-default via a single statement that
 * grants anonymous `s3:GetObject` on everything EXCEPT a small, explicitly
 * listed set of *private* prefixes (and the `staging/` upload area):
 *
 *   { "Sid": "PublicReadExceptPrivate", "Effect": "Allow", "Principal": "*",
 *     "Action": "s3:GetObject",
 *     "NotResource": ["arn:aws:s3:::<bucket>/staging/*",
 *                     "arn:aws:s3:::<bucket>/prepublish/*",
 *                     "arn:aws:s3:::<bucket>/<privateId>/*", ...] }
 *
 * `staging/*` and `prepublish/*` are static: every write puts them in, neither is a dataset
 * id, and no transition removes them. A dataset stored under `prepublish/<id>/` is private by that
 * one entry and has none of its own (ADR 0194); the per-dataset entries are about `<id>/`.
 *
 * Why NotResource and not an explicit per-private `Deny`: an explicit `Deny`
 * with `Principal:*` overrides IAM identity-based Allows, which would break
 * the backend's and each user's *own* signed reads of private objects. With
 * NotResource, private prefixes simply receive no anonymous grant and remain
 * governed by the existing per-user / admin IAM identity policies — exactly
 * as before. Only the anonymous default flips from deny to allow. This policy
 * scales with the (small, short-lived) private set instead of the unbounded
 * public set.
 *
 * Compaction (#2497): the private set did not stay small. On 2026-11-27 the
 * live statement carried 628 entries and the policy was 20,431 of 20,480
 * bytes, so every new dataset's carve-out was refused. The carve-out list is
 * therefore written in a canonical compacted form computed from the set of
 * private ids:
 *
 *  - when all ten ids of a decade are private (`nm000540`..`nm000549`), one
 *    entry `arn:aws:s3:::<bucket>/nm00054?/*` replaces them (an S3 ARN `?`
 *    matches exactly one character);
 *  - when all ten decades of a hundred are private, one entry
 *    `.../nm0005??/*` replaces them;
 *  - when all 100 hundreds of a 10,000-id block are private, one entry
 *    `.../nm00????/*` replaces them.
 *
 * A wildcard is only ever written over ids that are themselves all private,
 * and never with `*` inside the id. Reads recognize all three forms as private.
 * Membership checks use the stored wildcard prefixes directly, while enumeration
 * and writes expand them into ids. Every write goes
 * through `buildPublicAccessStatement`, so the first write after deploy
 * compacts the whole list. See “The public-by-default bucket policy compacts
 * its private carve-outs” for the numbers and the capacity.
 *
 * Derivative carve-outs (ADR 0145, amendment of 2026-12-10): a public
 * dataset whose `license_tier` is `noderiv` or `unknown` keeps its derivative
 * folder private with one more entry,
 * `arn:aws:s3:::<bucket>/<id>/nemar-derivatives/*`. The entries are rebuilt
 * on every write from the set of such datasets the caller read from D1, are
 * never compacted (they are few), and are never written for a private
 * dataset (its whole prefix is already carved out). They do not make a
 * dataset private: `listPrivateDatasets` and `isDatasetPrivate` ignore them,
 * and `isDerivativesPrivate` answers for the derivative folder.
 *
 * The dataset carve-outs come first; the derivative entries take what the cap
 * leaves. When the exact entries do not fit, a write replaces all of them with
 * ONE closed entry (`closedDerivativesArn`: any id, then `/nemar-derivatives/`, then any key), which keeps
 * every derivative folder private (it never widens public access); the next
 * write that fits restores the exact entries. A write is refused only when
 * the dataset carve-outs and the closed entry together pass the cap.
 *
 * These functions are pure transforms over the policy document (no network),
 * so they are unit-testable. The S3 get/put wrappers live in s3.ts.
 */

import { PREPUBLISH_SEGMENT } from "../../../shared/storage-location.js";
import type { Bindings } from "../types/bindings.js";

type PolicyPrincipal = "*" | { [key: string]: string | string[] };
type PolicyCondition = Record<string, Record<string, string | string[]>>;

interface BasePolicyStatement {
  Sid?: string;
  Effect: "Allow" | "Deny";
  Principal?: PolicyPrincipal;
  Action: string | string[];
  Condition?: PolicyCondition;
}

/**
 * A bucket-policy statement. AWS rejects a statement that sets both `Resource`
 * and `NotResource` (MalformedPolicy), so the type makes them mutually
 * exclusive: every statement carries exactly one of them.
 */
export type PolicyStatement =
  | (BasePolicyStatement & { Resource: string | string[]; NotResource?: never })
  | (BasePolicyStatement & { NotResource: string | string[]; Resource?: never });

export interface BucketPolicy {
  Version: string;
  Statement: PolicyStatement[];
}

/** Sid of the single public-read statement. */
export const PUBLIC_ACCESS_SID = "PublicReadExceptPrivate";

/** Top-level prefix used for in-flight PR upload staging (never public). */
export const STAGING_PREFIX = "staging";

/**
 * The top-level prefixes that are private in every policy this module writes, whatever is stored
 * there: pull request staging, and every dataset that has not been published (ADR 0194).
 */
export const STATIC_PRIVATE_PREFIXES: readonly string[] = [STAGING_PREFIX, PREPUBLISH_SEGMENT];

/** The folder under a dataset's prefix that holds NEMAR's derivatives. */
export const DERIVATIVES_FOLDER = "nemar-derivatives";

/**
 * The license tiers whose datasets' derivative folders stay private: a
 * NoDerivatives license forbids publishing a derivative, and an unknown one
 * cannot be shown to permit it.
 */
export const DERIVATIVE_CARVE_OUT_TIERS = ["noderiv", "unknown"] as const;

/** True when a dataset of this license tier keeps its derivative folder private. */
export function isDerivativeCarveOutTier(tier: string | null | undefined): boolean {
  return (DERIVATIVE_CARVE_OUT_TIERS as readonly string[]).includes(tier ?? "");
}

/**
 * Stable log tag for a policy written with the closed derivative entry because
 * the exact derivative entries did not fit beside the dataset carve-outs.
 */
export const POLICY_DERIVATIVES_CLOSED_TAG = "[bucket-policy:derivatives-closed]";

/** AWS hard limit on a bucket policy document, in bytes. */
export const MAX_BUCKET_POLICY_BYTES = 20480;

const POLICY_VERSION = "2012-10-17";

function bucketArn(bucket: string, suffix: string): string {
  return `arn:aws:s3:::${bucket}/${suffix}`;
}

/**
 * ARN pattern matching every object under a dataset (or staging) prefix.
 *
 * The carve-outs in this module are about the public root by definition: they list what is private
 * there. So they build `<id>/` themselves and do not read a dataset's storage location (ADR 0194).
 */
export function prefixArn(bucket: string, prefix: string): string {
  return bucketArn(bucket, `${prefix}/*`);
}

/** Parse a prefix id back out of a `arn:aws:s3:::<bucket>/<id>/*` resource. */
export function prefixIdFromArn(bucket: string, arn: string): string | null {
  const head = `arn:aws:s3:::${bucket}/`;
  if (!arn.startsWith(head) || !arn.endsWith("/*")) return null;
  const id = arn.slice(head.length, -"/*".length);
  if (id === "" || id.includes("/")) return null;
  return id;
}

/** ARN pattern matching every object in a dataset's derivative folder. */
export function derivativesArn(bucket: string, datasetId: string): string {
  return bucketArn(bucket, `${datasetId}/${DERIVATIVES_FOLDER}/*`);
}

/**
 * The closed derivative entry: every object of every dataset's derivative
 * folder (`*` in an S3 ARN matches any run of characters, `/` included, so it
 * also matches a deeper `nemar-derivatives/` folder, which only adds privacy).
 */
export function closedDerivativesArn(bucket: string): string {
  return bucketArn(bucket, `*/${DERIVATIVES_FOLDER}/*`);
}

/** Parse a dataset id back out of a `arn:aws:s3:::<bucket>/<id>/nemar-derivatives/*` resource. */
function derivativeIdFromArn(bucket: string, arn: string): string | null {
  const head = `arn:aws:s3:::${bucket}/`;
  const tail = `/${DERIVATIVES_FOLDER}/*`;
  if (!arn.startsWith(head) || !arn.endsWith(tail)) return null;
  const id = arn.slice(head.length, -tail.length);
  return COMPACTABLE_ID.test(id) ? id : null;
}

function toArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? [...value] : [value];
}

/**
 * Shape of a dataset id the compaction may group: two lowercase letters and
 * six digits (`nm000540`, `on004350`, `xx090001`). An id of any other shape is
 * still carved out, but only ever as an explicit entry.
 */
const COMPACTABLE_ID = /^[a-z]{2}\d{6}$/;
const DATASET_ID_LENGTH = 8;
/** `nm00054?`: the ten ids `nm000540`..`nm000549`. */
const DECADE_WILDCARD = /^([a-z]{2}\d{5})\?$/;
/** `nm0005??`: the hundred ids `nm000500`..`nm000599`. */
const HUNDRED_WILDCARD = /^([a-z]{2}\d{4})\?\?$/;
/** `nm00????`: the 10,000 ids `nm000000`..`nm009999`. */
const TEN_THOUSAND_WILDCARD = /^([a-z]{2}\d{2})\?\?\?\?$/;

/** The carve-out of a public-read statement, with wildcards still packed. */
interface CarveOut {
  /** Dataset ids with explicit entries. */
  ids: Set<string>;
  /** Prefixes of the stored dataset wildcards, without their question marks. */
  wildcardPrefixes: Set<string>;
  wildcardExpansionCounts?: Map<string, number>;
  /** Every dataset id whose derivative folder has an entry of its own. */
  derivativeIds: Set<string>;
  /** Whether the closed derivative entry is present (every derivative folder private). */
  derivativesClosed: boolean;
  /**
   * Entries kept verbatim because they are neither static nor a dataset
   * id nor a wildcard this module writes (a hand-added ARN, another bucket's
   * ARN, a `*` pattern). Kept so a rewrite never widens public access.
   */
  opaque: string[];
}

function readCarveOut(
  policy: BucketPolicy | null,
  bucket: string,
  wildcardExpansionCounts?: Map<string, number>,
): CarveOut {
  const ids = new Set<string>();
  const wildcardPrefixes = new Set<string>();
  const derivativeIds = new Set<string>();
  const opaque: string[] = [];
  let derivativesClosed = false;
  const stmt = policy?.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID);
  const closedArn = closedDerivativesArn(bucket);
  for (const arn of toArray(stmt?.NotResource)) {
    if (arn === closedArn) {
      derivativesClosed = true;
      continue;
    }
    const derivativeId = derivativeIdFromArn(bucket, arn);
    if (derivativeId !== null) {
      derivativeIds.add(derivativeId);
      continue;
    }
    const id = prefixIdFromArn(bucket, arn);
    if (id === null) {
      opaque.push(arn);
      continue;
    }
    if (STATIC_PRIVATE_PREFIXES.includes(id)) continue; // always re-added by the builder
    const wildcardPrefix = (DECADE_WILDCARD.exec(id) ??
      HUNDRED_WILDCARD.exec(id) ??
      TEN_THOUSAND_WILDCARD.exec(id))?.[1];
    if (wildcardPrefix !== undefined) {
      wildcardPrefixes.add(wildcardPrefix);
      continue;
    }
    if (id.includes("?") || id.includes("*")) {
      opaque.push(arn);
      continue;
    }
    ids.add(id);
  }
  return {
    ids,
    wildcardPrefixes,
    wildcardExpansionCounts,
    derivativeIds,
    derivativesClosed,
    opaque,
  };
}

function coversPrivateId({ ids, wildcardPrefixes }: CarveOut, datasetId: string): boolean {
  return (
    ids.has(datasetId) ||
    (COMPACTABLE_ID.test(datasetId) &&
      (wildcardPrefixes.has(datasetId.slice(0, -1)) ||
        wildcardPrefixes.has(datasetId.slice(0, -2)) ||
        wildcardPrefixes.has(datasetId.slice(0, -4))))
  );
}

function expandPrivateIds({
  ids,
  wildcardPrefixes,
  wildcardExpansionCounts,
}: CarveOut): Set<string> {
  const expanded = new Set(ids);
  for (const prefix of wildcardPrefixes) {
    if (wildcardExpansionCounts) {
      wildcardExpansionCounts.set(prefix, (wildcardExpansionCounts.get(prefix) ?? 0) + 1);
    }
    const width = DATASET_ID_LENGTH - prefix.length;
    const count = 10 ** width;
    for (let offset = 0; offset < count; offset++) {
      expanded.add(`${prefix}${String(offset).padStart(width, "0")}`);
    }
  }
  return expanded;
}

/**
 * Compact a set of private ids into carve-out prefixes: a full decade becomes
 * `<id minus last digit>?`, ten full decades of a hundred become
 * `<id minus last two digits>??`, and 100 full hundreds become
 * `<id minus last four digits>????`. Every other id stays explicit. Output is
 * sorted. A wildcard is emitted only when every id it matches is in `ids`.
 */
export function compactPrivateIds(ids: Iterable<string>): string[] {
  const unique = [...new Set(ids)];
  const explicit: string[] = [];
  const byDecade = new Map<string, number>();
  for (const id of unique) {
    if (COMPACTABLE_ID.test(id)) {
      const key = id.slice(0, -1);
      byDecade.set(key, (byDecade.get(key) ?? 0) + 1);
    }
  }
  const fullDecades = new Set([...byDecade].filter(([, n]) => n === 10).map(([k]) => k));
  const byHundred = new Map<string, number>();
  for (const decade of fullDecades) {
    const key = decade.slice(0, -1);
    byHundred.set(key, (byHundred.get(key) ?? 0) + 1);
  }
  const fullHundreds = new Set([...byHundred].filter(([, n]) => n === 10).map(([k]) => k));
  const byTenThousand = new Map<string, number>();
  for (const hundred of fullHundreds) {
    const key = hundred.slice(0, -2);
    byTenThousand.set(key, (byTenThousand.get(key) ?? 0) + 1);
  }
  const fullTenThousands = new Set([...byTenThousand].filter(([, n]) => n === 100).map(([k]) => k));

  const out = new Set<string>();
  for (const id of unique) {
    if (!COMPACTABLE_ID.test(id)) {
      explicit.push(id);
      continue;
    }
    const decade = id.slice(0, -1);
    const hundred = id.slice(0, -2);
    const tenThousand = id.slice(0, -4);
    if (fullTenThousands.has(tenThousand)) out.add(`${tenThousand}????`);
    else if (fullHundreds.has(hundred)) out.add(`${hundred}??`);
    else if (fullDecades.has(decade)) out.add(`${decade}?`);
    else out.add(id);
  }
  for (const id of explicit) out.add(id);
  return [...out].sort();
}

/**
 * The derivative entries a policy carries for `privateIds`: every id of
 * `derivativeIds` that is not itself private (a private dataset's whole prefix
 * is already carved out), sorted and de-duplicated. Ids that are not of the
 * allocator's shape are dropped, so nothing but a dataset id reaches an ARN.
 */
export function derivativeCarveOutIds(
  privateIds: Iterable<string>,
  derivativeIds: Iterable<string>,
): string[] {
  const priv = new Set(privateIds);
  return [...new Set(derivativeIds)]
    .filter((id) => COMPACTABLE_ID.test(id) && !priv.has(id))
    .sort();
}

/**
 * The derivative entries of a statement: one per id (`derivativeCarveOutIds`
 * of these), or the closed entry in place of all of them.
 */
export type DerivativeEntries = Iterable<string> | "closed";

/**
 * Build the single public-read statement for a given set of private dataset
 * ids, in the canonical compacted form (see the file header). The static
 * prefixes are always excluded first; the derivative entries (see
 * `derivativeCarveOutIds`, or the closed entry) follow the private ones,
 * never compacted; `opaque` entries (unrecognized ARNs read from a live
 * policy) are appended verbatim.
 */
export function buildPublicAccessStatement(
  bucket: string,
  privateDatasetIds: Iterable<string>,
  opaque: Iterable<string> = [],
  derivatives: DerivativeEntries = [],
): PolicyStatement {
  const priv = [...privateDatasetIds];
  const derivativeArns =
    derivatives === "closed"
      ? [closedDerivativesArn(bucket)]
      : derivativeCarveOutIds(priv, derivatives).map((id) => derivativesArn(bucket, id));
  const notResource = [
    ...STATIC_PRIVATE_PREFIXES.map((prefix) => prefixArn(bucket, prefix)),
    ...compactPrivateIds(priv).map((id) => prefixArn(bucket, id)),
    ...derivativeArns,
    ...[...new Set(opaque)].sort(),
  ];
  return {
    Sid: PUBLIC_ACCESS_SID,
    Effect: "Allow",
    Principal: "*",
    Action: "s3:GetObject",
    NotResource: notResource,
  };
}

/** Build a complete public-access policy from a set of private dataset ids. */
export function buildPublicAccessPolicy(
  bucket: string,
  privateDatasetIds: Iterable<string>,
): BucketPolicy {
  return {
    Version: POLICY_VERSION,
    Statement: [buildPublicAccessStatement(bucket, privateDatasetIds)],
  };
}

/**
 * Read the set of private dataset ids out of an existing policy's public-read
 * statement, sorted, with wildcard entries (`nm00054?`, `nm0005??`, `nm00????`) expanded
 * into the ids they cover. Returns an empty array if the statement is absent.
 *
 * Reads only the `NotResource` list of the `PUBLIC_ACCESS_SID` statement and
 * ignores its `Effect`/`Principal`. This is intentional and self-healing:
 * `addPrivateDataset` / `removePrivateDataset` always rewrite the statement to
 * the canonical `Allow Principal:* GetObject` form via
 * `buildPublicAccessStatement`, so a hand-edited live policy is corrected on
 * the next transition.
 */
export function listPrivateDatasets(policy: BucketPolicy | null, bucket: string): string[] {
  return [...expandPrivateIds(readCarveOut(policy, bucket))].sort();
}

/**
 * Derive the set of prefixes that are publicly readable under a given policy,
 * used by the one-time migration to preserve equal access.
 *
 * Handles both shapes so the migration is idempotent:
 *  - an already-migrated policy (has the `PUBLIC_ACCESS_SID` NotResource
 *    statement): public = every prefix not carved out as private,
 *  - a legacy allow-list policy (per-dataset `Allow Principal:* GetObject`
 *    statements): public = the datasets named by those statements' resources.
 *
 * `null` policy means nothing is public.
 */
export function derivePublicPrefixes(
  policy: BucketPolicy | null,
  bucket: string,
  allPrefixes: string[],
): Set<string> {
  const pub = new Set<string>();
  if (!policy) return pub;

  for (const s of policy.Statement) {
    if (s.Sid === PUBLIC_ACCESS_SID) {
      // Already migrated: public = everything not carved out as private.
      const priv = new Set(listPrivateDatasets(policy, bucket));
      for (const p of allPrefixes) {
        if (!STATIC_PRIVATE_PREFIXES.includes(p) && !priv.has(p)) pub.add(p);
      }
      continue;
    }

    const principalIsPublic =
      s.Principal === "*" ||
      (typeof s.Principal === "object" &&
        s.Principal !== null &&
        Object.values(s.Principal).some((v) => v === "*" || (Array.isArray(v) && v.includes("*"))));
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
    if (s.Effect === "Allow" && principalIsPublic && actions.includes("s3:GetObject")) {
      for (const r of toArray(s.Resource)) {
        const id = prefixIdFromArn(bucket, r);
        if (id !== null && !STATIC_PRIVATE_PREFIXES.includes(id)) pub.add(id);
      }
    }
  }
  return pub;
}

/**
 * True when the live policy's public-read statement leaves out all of `prepublish/`. Read before
 * anything is written there, and by the administrator's rewrite, which adds the entry to a policy
 * written before it existed.
 */
export function excludesPrepublish(policy: BucketPolicy | null, bucket: string): boolean {
  const stmt = policy?.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID);
  return toArray(stmt?.NotResource).includes(prefixArn(bucket, PREPUBLISH_SEGMENT));
}

/**
 * True if the dataset's public root `<id>/` is carved out (private) in the policy. It says nothing
 * about a dataset stored under `prepublish/`, which the static entry keeps private.
 */
export function isDatasetPrivate(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
): boolean {
  return coversPrivateId(readCarveOut(policy, bucket), datasetId);
}

/**
 * True if the dataset's derivative folder is carved out of public access:
 * its whole prefix is private, the folder has an entry of its own, or the
 * closed entry keeps every derivative folder private.
 */
export function isDerivativesPrivate(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
): boolean {
  const carveOut = readCarveOut(policy, bucket);
  return (
    carveOut.derivativesClosed ||
    carveOut.derivativeIds.has(datasetId) ||
    coversPrivateId(carveOut, datasetId)
  );
}

/** The ids whose derivative folder has an entry of its own in the policy, sorted. */
export function listDerivativeCarveOuts(policy: BucketPolicy | null, bucket: string): string[] {
  return [...readCarveOut(policy, bucket).derivativeIds].sort();
}

/** True when the policy carries the closed derivative entry. */
export function areDerivativesClosed(policy: BucketPolicy | null, bucket: string): boolean {
  return readCarveOut(policy, bucket).derivativesClosed;
}

function carveOutDerivativeKey({ derivativeIds, derivativesClosed }: CarveOut): string {
  return derivativesClosed ? "closed" : [...derivativeIds].sort().join(",");
}

/**
 * The derivative state of a policy as one comparable value: `closed`, or its
 * exact entries. Two policies with equal keys keep the same folders private.
 */
export function derivativeStateKey(policy: BucketPolicy | null, bucket: string): string {
  return carveOutDerivativeKey(readCarveOut(policy, bucket));
}

/**
 * Return a policy whose public-read statement reflects the given private set,
 * compacted. Preserves every other statement (operates only on
 * PUBLIC_ACCESS_SID), the statement's opaque entries, and always keeps
 * the static prefixes excluded. The derivative entries are rebuilt from
 * `derivativeIds` (the ids of every dataset whose tier keeps its derivatives
 * private, read from D1 by the caller). When it is omitted, the policy keeps
 * its existing derivative entries (less those of ids now private) and a closed
 * entry stays closed; a dataset made public without the set gets no entry.
 *
 * The dataset carve-outs come first: when the exact derivative entries would
 * take the policy past the cap, the closed entry replaces them (the caller
 * still prices the result, and refuses it when even that does not fit).
 */
function withPrivateSet(
  policy: BucketPolicy | null,
  bucket: string,
  carveOut: CarveOut,
  privateIds: Iterable<string>,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  const priv = [...privateIds];
  const assemble = (derivatives: DerivativeEntries): BucketPolicy => {
    const statement = buildPublicAccessStatement(bucket, priv, carveOut.opaque, derivatives);
    if (!policy) return { Version: POLICY_VERSION, Statement: [statement] };
    const others = policy.Statement.filter((s) => s.Sid !== PUBLIC_ACCESS_SID);
    return { Version: policy.Version || POLICY_VERSION, Statement: [statement, ...others] };
  };
  if (derivativeIds === undefined && carveOut.derivativesClosed) return assemble("closed");
  const wanted = derivativeIds ?? carveOut.derivativeIds;
  const exact = assemble(wanted);
  if (
    derivativeCarveOutIds(priv, wanted).length === 0 ||
    policyByteSize(exact) <= MAX_BUCKET_POLICY_BYTES
  ) {
    return exact;
  }
  return assemble("closed");
}

/**
 * Ensure the public-read statement exists (creating it with the static
 * prefixes excluded if missing), without changing the private set otherwise.
 */
export function ensurePublicAccessStatement(
  policy: BucketPolicy | null,
  bucket: string,
): BucketPolicy {
  const carveOut = readCarveOut(policy, bucket);
  return withPrivateSet(policy, bucket, carveOut, expandPrivateIds(carveOut));
}

/**
 * The policy the one-time migration (`scripts/migrate-s3-public-policy.ts`)
 * writes: the public-read statement for `privateIds`, keeping the live
 * statement's opaque carve-out entries (a rewrite never widens public access),
 * followed by the `preserved` statements.
 */
export function buildMigratedPolicy(
  current: BucketPolicy | null,
  bucket: string,
  privateIds: Iterable<string>,
  preserved: PolicyStatement[],
): BucketPolicy {
  const carveOut = readCarveOut(current, bucket);
  return {
    Version: current?.Version ?? POLICY_VERSION,
    Statement: [
      buildPublicAccessStatement(
        bucket,
        privateIds,
        carveOut.opaque,
        carveOut.derivativesClosed ? "closed" : carveOut.derivativeIds,
      ),
      ...preserved,
    ],
  };
}

function withDatasetVisibility(
  policy: BucketPolicy | null,
  bucket: string,
  carveOut: CarveOut,
  datasetId: string,
  makePrivate: boolean,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  const ids = expandPrivateIds(carveOut);
  if (makePrivate) ids.add(datasetId);
  else ids.delete(datasetId);
  return withPrivateSet(policy, bucket, carveOut, ids, derivativeIds);
}

/**
 * Add a dataset to the private carve-out (make its objects non-public).
 * Idempotent. `derivativeIds` rebuilds the derivative entries (see
 * `withPrivateSet`); omitted, the policy's own are kept.
 */
export function addPrivateDataset(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  return withDatasetVisibility(
    policy,
    bucket,
    readCarveOut(policy, bucket),
    datasetId,
    true,
    derivativeIds,
  );
}

/**
 * Remove a dataset from the private carve-out (make its objects public).
 * Idempotent. When the id is covered by a wildcard, the wildcard is expanded
 * into its ids, this one is dropped, and the rest are recompacted, so the
 * other ids of the decade stay private. `derivativeIds` rebuilds the
 * derivative entries (see `withPrivateSet`); omitted, the policy's own are
 * kept, so a dataset made public without it gets no derivative entry.
 */
export function removePrivateDataset(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  return withDatasetVisibility(
    policy,
    bucket,
    readCarveOut(policy, bucket),
    datasetId,
    false,
    derivativeIds,
  );
}

/**
 * The entry that keeps the dataset's public root private, as the policy spells it: its id, or the wildcard it
 * is part of (`nm00054?`, `nm0005??`, `nm00????`); null when it has none.
 */
export function privateEntryOf(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
): string | null {
  const { ids, wildcardPrefixes } = readCarveOut(policy, bucket);
  if (COMPACTABLE_ID.test(datasetId)) {
    for (const width of [1, 2, 4]) {
      const prefix = datasetId.slice(0, -width);
      if (wildcardPrefixes.has(prefix)) return `${prefix}${"?".repeat(width)}`;
    }
  }
  return ids.has(datasetId) ? datasetId : null;
}

/** What taking the entries of some moved datasets out of the policy would come to. */
export interface EntryDropPlan {
  /** Candidate policy document that would be written. */
  next: BucketPolicy;
  /** The ids that have an entry now. None: nothing is written. */
  dropped: string[];
  bytes: number;
  /** The size of the same policy with the entries still in it, written the way every write is. */
  bytesWithThem: number;
}

/**
 * Price the policy without the entries of `datasetIds`, which moved away from their public roots. Taking one id
 * out of a wildcard spells out the others it covers, so it can grow. Both sizes hold the derivative entries of
 * `derivativeIds`, so the difference is these entries and nothing else.
 */
export function planEntryDrop(
  policy: BucketPolicy,
  bucket: string,
  datasetIds: Iterable<string>,
  derivativeIds: Iterable<string>,
): EntryDropPlan {
  const carveOut = readCarveOut(policy, bucket);
  const all = expandPrivateIds(carveOut);
  const dropped = [...new Set(datasetIds)].filter((id) => all.has(id)).sort();
  const derivatives = [...derivativeIds];
  const kept = new Set(all);
  for (const id of dropped) kept.delete(id);
  const next = withPrivateSet(policy, bucket, carveOut, kept, derivatives);
  return {
    next,
    dropped,
    bytes: policyByteSize(next),
    bytesWithThem: policyByteSize(withPrivateSet(policy, bucket, carveOut, all, derivatives)),
  };
}

/**
 * The policy with the exact derivative entries of `derivativeIds`, whatever
 * their size: what a write would hold if the cap were no object. Used to say
 * how far over the cap the exact entries are when the closed one is written.
 */
export function withExactDerivativeCarveOuts(
  policy: BucketPolicy,
  bucket: string,
  derivativeIds: Iterable<string>,
): BucketPolicy {
  const carveOut = readCarveOut(policy, bucket);
  const statement = buildPublicAccessStatement(
    bucket,
    expandPrivateIds(carveOut),
    carveOut.opaque,
    derivativeIds,
  );
  const others = policy.Statement.filter((s) => s.Sid !== PUBLIC_ACCESS_SID);
  return { Version: policy.Version || POLICY_VERSION, Statement: [statement, ...others] };
}

/**
 * Rebuild only the derivative entries from `derivativeIds`, keeping the
 * private set as it is (compacted canonically, like every write).
 */
export function withDerivativeCarveOuts(
  policy: BucketPolicy | null,
  bucket: string,
  derivativeIds: Iterable<string>,
): BucketPolicy {
  const carveOut = readCarveOut(policy, bucket);
  return withPrivateSet(policy, bucket, carveOut, expandPrivateIds(carveOut), derivativeIds);
}

/** Serialized byte size of a policy document (UTF-8), for the 20KB cap check. */
export function policyByteSize(policy: BucketPolicy): number {
  return new TextEncoder().encode(JSON.stringify(policy)).length;
}

/** Fraction of the cap above which a write logs `POLICY_NEAR_CAP_TAG`. */
export const POLICY_WARN_FRACTION = 0.8;

/** Stable log tag for a bucket policy written above `POLICY_WARN_FRACTION` of the cap. */
export const POLICY_NEAR_CAP_TAG = "[bucket-policy:near-cap]";

/** Stable log tag for a dataset creation refused because the policy is full. */
export const POLICY_FULL_TAG = "[bucket-policy:full]";

/**
 * Whether one more private dataset fits under the cap, checked before a new
 * dataset is created (#2497). Prices the worst case, one more explicit entry
 * on top of the canonical compacted policy: a real id can only cost that much
 * or less (completing a decade makes the policy smaller). The placeholder
 * never matches the compactable id shape, so it is always explicit.
 *
 * Derivative entries are priced at their smallest form: `addPrivateDataset`
 * keeps the policy's own derivative entries and, through `withPrivateSet`,
 * replaces them with the closed entry when they do not fit. So the check
 * prices the dataset carve-outs, one more entry and at most the closed entry,
 * and a create is refused only when the dataset carve-outs themselves are
 * full, never because of derivative entries (ADR 0145, amendment of
 * 2026-12-10).
 */
export function hasHeadroomForNewDataset(
  policy: BucketPolicy | null,
  bucket: string,
): { ok: boolean; bytes: number } {
  const next = addPrivateDataset(policy, bucket, "~".repeat(DATASET_ID_LENGTH));
  const bytes = policyByteSize(next);
  return { ok: bytes <= MAX_BUCKET_POLICY_BYTES, bytes };
}

/**
 * Planned outcome of a single dataset visibility transition (`makePrivate`:
 * true to carve out as private, false to make public). Shared by the read-only
 * publication preflight (#3187) and `transitionDatasetVisibility` in s3.ts so
 * the candidate policy, no-op fast path, byte count, and wildcard-expansion
 * diagnosis can never drift.
 */
export interface VisibilityTransitionPlan {
  /** Candidate policy document that would be written. */
  next: BucketPolicy;
  /** True when the live policy already matches the target dataset + derivative state, so no PUT is needed. */
  noWriteNeeded: boolean;
  /** Projected UTF-8 byte size of `next` (or `currentBytes` when `noWriteNeeded` is true). */
  bytes: number;
  /** Current UTF-8 byte size of the live policy (0 when null). */
  currentBytes: number;
  /** True when `next` fell back to `closedDerivativesArn` to stay under the cap (ADR 0145). */
  derivativesClosed: boolean;
  /** True when making `datasetId` public expands a wildcard carve-out (`?`, `??`, `????`). */
  expandedWildcard: boolean;
}

/**
 * Compute the exact candidate policy and size for a dataset visibility
 * transition without performing any I/O.
 * Tests can supply a map to count expansions by wildcard prefix during the plan.
 */
export function planVisibilityTransition(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  makePrivate: boolean,
  derivativeIds?: Iterable<string>,
  wildcardExpansionCounts?: Map<string, number>,
): VisibilityTransitionPlan {
  const currentBytes = policy ? policyByteSize(policy) : 0;
  const current = readCarveOut(policy, bucket, wildcardExpansionCounts);
  const currentlyPrivate = coversPrivateId(current, datasetId);
  const next = withDatasetVisibility(
    policy,
    bucket,
    current,
    datasetId,
    makePrivate,
    derivativeIds,
  );
  const nextCarveOut = readCarveOut(next, bucket, wildcardExpansionCounts);
  const noWriteNeeded =
    currentlyPrivate === makePrivate &&
    carveOutDerivativeKey(current) === carveOutDerivativeKey(nextCarveOut);
  const bytes = noWriteNeeded ? currentBytes : policyByteSize(next);
  return {
    next,
    noWriteNeeded,
    bytes,
    currentBytes,
    derivativesClosed: nextCarveOut.derivativesClosed,
    expandedWildcard: !makePrivate && currentlyPrivate && !current.ids.has(datasetId),
  };
}

/**
 * Result of a read-only bucket-policy size preflight for making a dataset
 * public (#3187).
 */
export interface PublicPolicyPreflight {
  /** True when the candidate policy fits within `MAX_BUCKET_POLICY_BYTES` (or no write is needed). */
  ok: boolean;
  /** Projected UTF-8 byte size of the policy that `markDatasetPublic` would write (or current size if no write is needed). */
  bytes: number;
  /** Current UTF-8 byte size of the live policy (0 when null). */
  currentBytes: number;
  /** Hard AWS bucket-policy cap (`MAX_BUCKET_POLICY_BYTES`). */
  capBytes: number;
  /** True when the dataset and derivative state already match the candidate policy, so no PUT is needed. */
  noWriteNeeded: boolean;
  /** True when the candidate policy fell back to `closedDerivativesArn` to stay under the cap (ADR 0145). */
  derivativesClosed: boolean;
  /** True when making `datasetId` public expands a wildcard carve-out (`?`, `??`, `????`). */
  expandedWildcard: boolean;
}

/**
 * Read-only size preflight for making `datasetId` public.
 *
 * Uses the same `planVisibilityTransition` as `transitionDatasetVisibility`,
 * including the `closedDerivativesArn` fallback, to price the prospective write.
 */
export function preflightPublicPolicySize(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds?: Iterable<string>,
): PublicPolicyPreflight {
  const plan = planVisibilityTransition(policy, bucket, datasetId, false, derivativeIds);
  return {
    ok: plan.noWriteNeeded || plan.bytes <= MAX_BUCKET_POLICY_BYTES,
    bytes: plan.bytes,
    currentBytes: plan.currentBytes,
    capBytes: MAX_BUCKET_POLICY_BYTES,
    noWriteNeeded: plan.noWriteNeeded,
    derivativesClosed: plan.derivativesClosed,
    expandedWildcard: plan.expandedWildcard,
  };
}

/** What a publication and taking it back would come to, priced before it is made. */
export interface PublicationUndoPlan {
  /** True when both writes fit, or making the dataset public writes none. */
  ok: boolean;
  /** Size of the larger of the two policies (the live policy's when no write is needed). */
  bytes: number;
}

/**
 * Price making `datasetId` public and its undo: the policy that the publication would write, and that one with
 * the dataset made private again. The second can be larger than the live policy, because every write adds the static entries that
 * an older policy lacks. So a publication can fit while its undo does not, and its files would stay public.
 */
export function planPublicationUndo(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds: readonly string[],
): PublicationUndoPlan {
  const publish = planVisibilityTransition(policy, bucket, datasetId, false, derivativeIds);
  if (publish.noWriteNeeded) return { ok: true, bytes: publish.currentBytes };
  const undo = planVisibilityTransition(publish.next, bucket, datasetId, true, derivativeIds);
  const bytes = Math.max(publish.bytes, undo.bytes);
  return { ok: bytes <= MAX_BUCKET_POLICY_BYTES, bytes };
}

/**
 * What every policy writer of s3.ts is given: the Worker's environment (its
 * D1, from which the derivative carve-outs are rebuilt at every write) and the
 * sink a write tells when it put the closed derivative entry. The sink is a
 * callback so s3.ts loads no mail module: `policyWriteContext(env)` in
 * storage-policy-alert.ts builds the one that mails the admins.
 */
export interface PolicyWriteContext {
  env: Bindings;
  /** Told after a write that put the closed entry; `exactBytes` is what the exact entries would have cost. */
  onDerivativesClosed(written: { bytes: number; exactBytes: number }): Promise<void>;
  /**
   * Told when a write ended without the entries of other private datasets, and which are there again.
   * `unverified`: the policy could not be read back, so there may be others.
   */
  onEntriesLost(lost: { restored: string[]; open: string[]; unverified: boolean }): Promise<void>;
}

/**
 * What a refused write was doing: a dataset creation/revert (`dataset`), a
 * publication approval (`publication`), a publication without one
 * (`direct_publication`: the administrator's direct publish, a withdrawn dataset
 * put back), or a rewrite of the derivative carve-outs alone (`derivatives`: a license-tier change, the administrator's
 * rewrite). The alert says which.
 */
export type PolicyWriteSource = "dataset" | "publication" | "direct_publication" | "derivatives";

/**
 * A policy write refused because the policy it would write is over AWS's cap
 * (#2497, ADR 0145): the dataset carve-outs (with the closed derivative entry,
 * when there are derivative entries) do not fit. Callers with an env pass it
 * to `alertIfPolicyFull` (storage-policy-alert.ts), which mails the condition
 * of its `source`. Re-exported by s3.ts, where the writers throw it.
 */
export class BucketPolicyFullError extends Error {
  constructor(
    message: string,
    readonly bytes: number,
    readonly source: PolicyWriteSource = "dataset",
  ) {
    super(message);
    this.name = "BucketPolicyFullError";
  }
}

/** True when a policy of `bytes` bytes is above `POLICY_WARN_FRACTION` of the cap. */
export function isPolicyNearCap(bytes: number): boolean {
  return bytes > MAX_BUCKET_POLICY_BYTES * POLICY_WARN_FRACTION;
}
