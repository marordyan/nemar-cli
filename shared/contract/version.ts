/**
 * Canonical dataset-version format for the NEMAR wire contract (epic #896, #898).
 *
 * A dataset version has ONE canonical wire form: the `v`-prefixed tag `vX.Y.Z`
 * (e.g. `v1.0.0`). D1 historically stored both bare (`1.0.0`) and tagged forms,
 * and the two backend surfaces disagreed: the data plane normalized to `v1.0.0`
 * under the key `latest`, while the catalog plane emitted the raw column under
 * `latest_version` — so `data.nemar.org` path-building and website rendering
 * drifted (a bare value yields `/<id>/1.0.0/`; a double-prefix yields `vv1.0.0`).
 * This module is the single source of truth both planes MUST route through.
 *
 * Zero deps beyond zod (extraction-ready for a standalone @nemar/contract pkg).
 */

import { z } from "zod";

/** Semver core, optionally `v`-prefixed, with the project's pre-release shapes. */
const VERSION_CORE = /^v?\d+\.\d+\.\d+(?:-(?:rc|alpha|beta)\d*)?$/;
/** Canonical tag form: MUST carry the `v` prefix. */
const VERSION_TAG = /^v\d+\.\d+\.\d+(?:-(?:rc|alpha|beta)\d*)?$/;

declare const versionTagBrand: unique symbol;
declare const bareVersionBrand: unique symbol;

/**
 * A dataset version in its canonical tag form (`v1.2.3`). Only `toVersionTag`
 * (and `versionTagSchema`, which runs it) produces one; a cast to it anywhere
 * else is a review finding. Assignable to `string`, so a reader needs nothing.
 *
 * The brand records which FORM was asked for, not that the string is a valid
 * version: `toVersionTag` validates nothing (`toVersionTag("")` is `"v"`).
 * Validate with `versionTagSchema` or `strictVersionTagSchema` where it matters.
 */
export type VersionTag = string & { readonly [versionTagBrand]: true };

/**
 * A dataset version in its bare form (`1.2.3`), as the D1 version column and
 * the manifest's `version` field hold it. Only `toBareVersion` (and
 * `toBareVersionAnyCase`, which runs it) produces one. Like `VersionTag`, the
 * brand records the form asked for, not validity.
 */
export type BareVersion = string & { readonly [bareVersionBrand]: true };

/**
 * Coerce any accepted version string to the canonical `v`-prefixed tag.
 * Idempotent: `toVersionTag("v1.0.0") === toVersionTag("1.0.0") === "v1.0.0"`.
 * (Promoted verbatim from services/data-router.ts so both planes share it.)
 */
export function toVersionTag(raw: string): VersionTag {
  return (/^v/.test(raw) ? raw : `v${raw}`) as VersionTag;
}

/** True when `s` is already the canonical `vX.Y.Z` tag form. */
export function isVersionTag(s: string): boolean {
  return VERSION_TAG.test(s);
}

/**
 * Strip the canonical tag back to the bare semver (`v1.0.0` -> `1.0.0`).
 * Only a lowercase `v` is stripped, and only one (`vv1.0.0` -> `v1.0.0`):
 * an uppercase `V1.0.0` is returned unchanged, so a `Version` field or a row
 * spelled that way still fails a comparison against `1.0.0` (the re-pull
 * version check refuses it as a disagreement). Inbound callbacks that must
 * accept `V` use `toBareVersionAnyCase`.
 */
export function toBareVersion(raw: string): BareVersion {
  return (raw.startsWith("v") ? raw.slice(1) : raw) as BareVersion;
}

/**
 * `toBareVersion` that also strips an uppercase `V`, for the two callback
 * routes (archive-ready and version-doi) that compare a caller-supplied
 * version against a stored one: no tag is ever written with a `V`, but an
 * inbound callback may carry one, and `V1.0.0` must not compare unequal to a
 * stored `1.0.0` there. Nowhere else accepts `V`.
 */
export function toBareVersionAnyCase(raw: string): BareVersion {
  return toBareVersion(raw.startsWith("V") ? `v${raw.slice(1)}` : raw);
}

/** Accepts bare or tagged input; the parsed OUTPUT is always the canonical tag. */
export const versionTagSchema = z
  .string()
  .regex(VERSION_CORE, "must be a semver version, optionally v-prefixed")
  .transform(toVersionTag);

/** Strict: only the already-canonical `vX.Y.Z` tag validates (no coercion). */
export const strictVersionTagSchema = z
  .string()
  .regex(VERSION_TAG, "must be the canonical v-prefixed tag (vX.Y.Z)");
