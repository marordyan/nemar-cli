/**
 * Constants and small helpers shared across the services/github/* modules.
 *
 * Moved verbatim from services/github.ts (#906, epic #902); the only
 * intentional changes are import paths and the `export` keyword on
 * GITHUB_API, VALIDATOR_VERSION, errText, and ghHeaders (previously private
 * to the monolith; needed cross-module now). These four are deliberately NOT
 * re-exported by the services/github barrel — they are internal wiring, not
 * public API.
 */

import { rawContentUrl as rawContentUrlFor } from "../../../../shared/mcp/raw-content-url.js";
import validatorPin from "../../../../validator-version.json" with { type: "json" };

export const VALIDATOR_VERSION = validatorPin.version;

// NEMAR_GITHUB_API_URL is a test-only override that points at a local
// Bun.serve fake. Stored on globalThis because the Workers runtime has no
// `process.env`; read at call time so test helpers can install the override
// after the module has loaded.
export function GITHUB_API(): string {
  const override = (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL;
  return override ?? "https://api.github.com";
}
// Dataset repos (nm000XXX) live in nemarDatasets org; tooling repos live in nemarOrg
export const ORG_NAME = "nemarDatasets";

/** OpenNeuro's own GitHub organization, whose repositories NEMAR's mirrors are copied from. */
export const OPENNEURO_GITHUB_ORG = "OpenNeuroDatasets";

/**
 * GitHub's raw content host.
 *
 * A CDN, not the REST API, and the difference is load-bearing: a response from
 * here carries no `x-ratelimit-*` header and spends none of the installation's
 * hourly `core` budget, which publishing, imports and every sweep share. That
 * is why the data plane's git-file broker reads through this host rather than
 * the blobs API -- one cold dataset download is thousands of files, and
 * through the REST API that alone would exhaust the org's quota.
 *
 * It serves a PRIVATE repo when the request carries an installation token
 * (verified against `nemarDatasets/nm099999`: anonymous 404, authenticated
 * 200), which is what lets a dataset stay readable while its repo does not.
 */
export const GITHUB_RAW_ORIGIN = "https://raw.githubusercontent.com";

/**
 * `<base>/<org>/<repo>/<ref>/<encoded path>`: the shared builder
 * (`shared/mcp/raw-content-url.ts`) with `org` defaulting to nemarDatasets,
 * where each dataset's repo is named after its own id, so `repo` is the dataset
 * id; the upstream staleness report passes {@link OPENNEURO_GITHUB_ORG} and an
 * OpenNeuro `ds######` instead.
 */
export function rawContentUrl(
  base: string,
  repo: string,
  ref: string,
  path: string,
  org: string = ORG_NAME,
): string {
  return rawContentUrlFor(base, repo, ref, path, org);
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function ghHeaders(pat: string): Record<string, string> {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "NEMAR-API",
  };
}
