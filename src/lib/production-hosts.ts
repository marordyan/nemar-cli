/**
 * The production hosts: every name that reaches NEMAR's production backend, its data or a
 * service that checks a key against production accounts.
 *
 * One list, read by three things that must agree:
 *
 *   - the data host derivation (`src/lib/data-hosts.ts`): a production data host is a default
 *     only for a production API, and `NEMAR_DATA_HOSTS` cannot add one under any other API;
 *   - the live test fence (`test/live-target.ts`, `test/setup.ts`): a live suite aimed at one
 *     of these is aimed at production;
 *   - the CI deny step (`scripts/ci/deny-production-hosts.sh`), which carries its own copy
 *     because it runs before dependencies are installed; `test/production-hosts-deny.unit.test.ts`
 *     fails when the two lists differ.
 *
 * `nemar-api.sccn-org.workers.dev` is the production Worker's own name
 * (`backend/wrangler-sccn.toml`), the same backend as `api.nemar.org`. `api.osc.earth` served
 * the legacy NEMAR API path (`src/lib/config.ts` migrates stored configs off it) and now hosts
 * the Open Science Assistant; no test and no non-production key belongs there.
 */

/** The production Worker's own name. */
export const PRODUCTION_WORKER_HOST = "nemar-api.sccn-org.workers.dev";

export const PRODUCTION_HOSTS = [
  "api.nemar.org",
  "data.nemar.org",
  "zarr.nemar.org",
  "mcp.nemar.org",
  "derivatives.nemar.org",
  "private.nemar.org",
  PRODUCTION_WORKER_HOST,
  "api.osc.earth",
] as const;

/**
 * A URL hostname as the lists compare it: lower-cased, with one trailing dot removed
 * (`api.nemar.org.` is the same DNS name, and WHATWG `URL` keeps the dot in `hostname`).
 */
export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

/** True when `hostname` (a URL's `hostname`, any case, an optional trailing dot) is production. */
export function isProductionHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return PRODUCTION_HOSTS.some((production) => production === host);
}
