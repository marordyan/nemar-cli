/**
 * The built-in NEMAR addresses, and what a message or a log may show of a URL setting.
 * Imports only the list of host names, which imports nothing: the debug log and the API client
 * both use this, and the API client uses the debug log.
 */

import { PRODUCTION_WORKER_HOST } from "./production-hosts.js";

/** How a message names the API URL, which the override or the saved account sets. */
export const API_URL_SETTING = "TEST_API_URL / the saved API URL";

export const DEFAULT_ZARR_BASE = "https://zarr.nemar.org";

/** The Zarr host that goes with each NEMAR API host. The staging Worker's own name maps like
 *  `api-test.nemar.org`, so a run aimed at it (CI, a dev build) reads staging Zarr and not
 *  production. Any other API host (a self-hosted backend) has no entry and falls back to
 *  {@link DEFAULT_ZARR_BASE}. */
export const ZARR_BASE_BY_API_HOST: Readonly<Record<string, string>> = {
  "api.nemar.org": DEFAULT_ZARR_BASE,
  "api-test.nemar.org": "https://zarr-test.nemar.org",
  "nemar-api-dev.sccn-org.workers.dev": "https://zarr-test.nemar.org",
};

/** Every base setting this code derives: the Zarr hosts, the API hosts, and each API's data
 *  plane (`<api>/data`, as `resolveBases` builds it). */
const API_BASES = [...Object.keys(ZARR_BASE_BY_API_HOST), PRODUCTION_WORKER_HOST].map(
  (host) => `https://${host}`,
);
const BUILT_IN_BASES: readonly string[] = [
  DEFAULT_ZARR_BASE,
  ...Object.values(ZARR_BASE_BY_API_HOST),
  ...API_BASES,
  ...API_BASES.map((api) => `${api}/data`),
];

const withoutTrailingSlashes = (value: string): string => value.replace(/\/+$/, "");

/** Is the setting `base` a built-in address, written as this code writes it (a trailing slash
 *  aside)? Compared as text, so any other spelling counts as custom. */
export function isBuiltInBase(base: string): boolean {
  return BUILT_IN_BASES.includes(withoutTrailingSlashes(base));
}

/** Is `url` the address `base`, or a path under it? */
export function isUnder(url: string, base: string): boolean {
  const root = withoutTrailingSlashes(base);
  return url === root || url.startsWith(`${root}/`);
}

/** The first built-in address `url` is, or is under. */
export function isUnderBuiltInBase(url: string): boolean {
  return BUILT_IN_BASES.some((base) => isUnder(url, base));
}

/**
 * `url` as a message or a log may show it. A URL setting can hold a secret in any part, its path
 * included, so `url` is shown only when the setting it was built from, `base`, is a built-in
 * address: what follows the base is built by this code from public values. Otherwise the answer
 * is `label`, which names the setting where the caller knows it.
 */
export function publicUrlOr(
  url: string,
  base: string | undefined,
  label = "a custom address",
): string {
  return base !== undefined && isBuiltInBase(base) && isUnder(url, base) ? url : label;
}
