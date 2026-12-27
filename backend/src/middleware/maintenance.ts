/**
 * Maintenance-mode middleware
 *
 * Freezes the API during infrastructure migrations or incidents. Toggled via
 * the MAINTENANCE_MODE env var; add it to wrangler-sccn.toml [vars] (or
 * [env.dev.vars] for dev only) and redeploy to flip. Unset = "off".
 */

import type { Context, Next } from "hono";
import { COMPUTE_JOB_ID_RE } from "../../../shared/contract/compute";

import { OIDC_PUBLIC_DOCUMENT_PATHS } from "../../../shared/oidc.js";
import type { Bindings, Variables } from "../types/bindings";
import {
  type ActiveMaintenanceMode,
  type MaintenanceMode,
  isMaintenanceMode,
} from "../types/maintenance";
import { redactSecretPaths } from "./access-log";
import { ERROR_REASON_HEADER, type ErrorReason } from "./server-errors";

type MaintenanceContext = Context<{ Bindings: Bindings; Variables: Variables }>;

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const ALWAYS_ALLOWED_PATHS = new Set(["/", "/health", "/notices"]);

// Discovery and the signing keys' public set live on the API host permanently (ADR 0119): a client that
// cannot fetch them during maintenance cannot validate a token it was already given. A READ of them:
// any other method of those paths is under the mode like everything else.
const PUBLIC_DOCUMENT_READS = new Set(["GET", "HEAD"]);

// Mutating routes that remain open in read-only so admins can still moderate
// (admin), GitHub webhooks can still deliver (webhooks), and a locked-out
// admin can re-authenticate (auth/login). Every other /auth mutation stays
// blocked.
const READ_ONLY_MUTATION_ALLOWLIST = ["/admin/", "/webhooks/"];
/**
 * The publication queue, closed in read-only although `/admin/` is open (#3310): every write under it
 * starts work or mail. An administrator who means it sends the override header; the CLI does when
 * NEMAR_MAINTENANCE_OVERRIDE is "1". `full` refuses with or without it.
 */
const PUBLICATION_QUEUE_PREFIX = "/admin/publish/";
export const MAINTENANCE_OVERRIDE_HEADER = "X-Nemar-Maintenance-Override";

const READ_ONLY_EXACT_MUTATIONS = new Set(["/auth/login"]);

/**
 * The compute launcher's three callbacks (`POST /compute/jobs/<job id>/bundle`, `/outputs` and
 * `/outputs/complete`) stay open in read-only mode, by exact shape and for POST only: a job that is
 * already running on a cluster has no way to hold its results, and a launcher refused here would fail a
 * job that did nothing wrong and was already paid for. They write only that job's own prefix and its own
 * row, behind a per-job token. `full` still refuses them (it refuses everything), and the person's own
 * `cancel` and `links` stay blocked in read-only like any other write (round 1 of #2041).
 *
 * The pattern is anchored at `/compute` and so does not match the `/nemar/compute/...` spelling the API
 * is also mounted at (this middleware sees the full path). That is deliberate and safe: the launcher's
 * address comes from `API_BASE_URL`, which carries no prefix, so nothing calls the other spelling, and
 * a miss refuses and never opens. The `/admin/`, `/webhooks/` and `/auth/login` allowlists above have
 * the same property. If `API_BASE_URL` ever gains the prefix, widen them all together. What each mode
 * does to the rest of compute (webhooks, the observer, admin routes, crons) is in ADR 0118, item 11 of
 * the amendment of 2026-11-04 (#2010).
 */
const LAUNCHER_CALLBACK_RE = /^\/compute\/jobs\/([^/]+)\/(?:bundle|outputs|outputs\/complete)$/;

function isLauncherCallback(method: string, path: string): boolean {
  if (method !== "POST") return false;
  const match = LAUNCHER_CALLBACK_RE.exec(path);
  return match !== null && COMPUTE_JOB_ID_RE.test(match[1] ?? "");
}

// The two OpenID Connect endpoints that are POSTs and only read (ADR 0119 rule 14): userinfo, which
// a client may call by POST, and introspection, which a partner's resource server calls on every
// request it checks. Their handlers write nothing, so read-only serves them: exact paths, POST only
// (a GET already passes as a read; PUT, DELETE and PATCH are refused like any other write), and only
// in read-only (`full` refuses them like everything else). The token endpoint and revocation write
// and stay refused, so in read-only no partner can refresh and partner sessions lapse within the
// access token's 15 minutes.
const READ_ONLY_OIDC_READS = new Set(["/oauth/userinfo", "/oauth/introspect"]);

/**
 * The public unsubscribe routes (epic #2260 phase 2), open in EVERY mode, `read-only` and `full`
 * alike, at both mounts: opting out of mail is never blocked by maintenance, because a person who
 * cannot stop the mail reports it as spam, and a mailbox provider's one-click POST that is refused
 * is retried or dropped. By exact shape only, so nothing else under `/mail` rides along: the
 * redirect and its one POST at `/mail/unsubscribe/<token>` (GET, HEAD, POST) and the JSON read at
 * `/mail/unsubscribe/<token>/info` (GET, HEAD only). Every other method or path is under the mode
 * like any other route. The routes need the database, so a D1 outage still answers an error; this
 * middleware is not what refuses them.
 */
const UNSUBSCRIBE_PAGE_RE = /^\/(?:nemar\/)?mail\/unsubscribe\/[^/]+$/;
const UNSUBSCRIBE_INFO_RE = /^\/(?:nemar\/)?mail\/unsubscribe\/[^/]+\/info$/;

export function isUnsubscribeRequest(method: string, path: string): boolean {
  if (method === "POST") return UNSUBSCRIBE_PAGE_RE.test(path);
  if (method === "GET" || method === "HEAD") {
    return UNSUBSCRIBE_PAGE_RE.test(path) || UNSUBSCRIBE_INFO_RE.test(path);
  }
  return false;
}

let warnedUnknownMode = false;

function parseMode(raw: string | undefined): MaintenanceMode {
  if (raw === undefined) return "off";
  if (isMaintenanceMode(raw)) return raw;
  if (!warnedUnknownMode) {
    warnedUnknownMode = true;
    console.error(
      `[maintenance] Unrecognized MAINTENANCE_MODE=${JSON.stringify(raw)}; treating as "off". Valid values: off, read-only, full.`,
    );
  }
  return "off";
}

function respond503(
  c: MaintenanceContext,
  mode: ActiveMaintenanceMode,
  message = "NEMAR is in maintenance mode. Please retry shortly.",
) {
  console.warn(
    `[maintenance] blocked ${c.req.method} ${redactSecretPaths(c.req.path)} (mode=${mode})`,
  );
  c.header("Retry-After", "3600");
  // For the entry point's `recordServerErrors`, which records it and removes the header.
  c.header(ERROR_REASON_HEADER, "maintenance" satisfies ErrorReason);
  return c.json(
    {
      error: "Service Unavailable",
      message,
      mode,
      eta: null,
    },
    503,
  );
}

/**
 * The same rule for a caller this middleware never sees: the `NemarApiRpc`
 * service-binding entrypoint (ADR 0078), which bypasses the HTTP stack. It
 * has no paths to allowlist, so what remains of the rule is the rule itself:
 * `full` refuses everything, `read-only` refuses writes, `off` (or an
 * unrecognised value, parsed exactly as above) refuses nothing.
 */
export function maintenanceRefuses(raw: string | undefined, access: "read" | "write"): boolean {
  const mode = parseMode(raw);
  if (mode === "off") return false;
  return mode === "full" || access === "write";
}

export async function maintenanceMode(c: MaintenanceContext, next: Next) {
  const mode = parseMode(c.env.MAINTENANCE_MODE);

  if (mode === "off") {
    await next();
    return;
  }

  const path = c.req.path;

  if (
    ALWAYS_ALLOWED_PATHS.has(path) ||
    (OIDC_PUBLIC_DOCUMENT_PATHS.includes(path) && PUBLIC_DOCUMENT_READS.has(c.req.method))
  ) {
    await next();
    return;
  }

  // Before `full` refuses everything: see UNSUBSCRIBE_PAGE_RE.
  if (isUnsubscribeRequest(c.req.method, path)) {
    await next();
    return;
  }

  if (mode === "full") {
    return respond503(c, mode);
  }

  if (READ_METHODS.has(c.req.method)) {
    await next();
    return;
  }

  if (
    READ_ONLY_EXACT_MUTATIONS.has(path) ||
    (c.req.method === "POST" && READ_ONLY_OIDC_READS.has(path))
  ) {
    await next();
    return;
  }

  if (
    path.startsWith(PUBLICATION_QUEUE_PREFIX) &&
    c.req.header(MAINTENANCE_OVERRIDE_HEADER) !== "1"
  ) {
    return respond503(
      c,
      mode,
      "NEMAR is in maintenance mode, so the publication queue is paused. An administrator who needs to act on it now can set NEMAR_MAINTENANCE_OVERRIDE=1.",
    );
  }

  if (READ_ONLY_MUTATION_ALLOWLIST.some((prefix) => path.startsWith(prefix))) {
    await next();
    return;
  }

  if (isLauncherCallback(c.req.method, path)) {
    await next();
    return;
  }

  return respond503(c, mode);
}
