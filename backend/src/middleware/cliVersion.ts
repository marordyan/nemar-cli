/**
 * CLI Version Enforcement Middleware
 *
 * Rejects requests from CLI versions older than the minimum required.
 * Pre-v0.6.3 clients used registerurl instead of the S3 special remote.
 * The minimum is v0.6.4, the first version to send the X-CLI-Version header.
 */

import type { Context, Next } from "hono";
import { cliUpdateCommand } from "../../../shared/cli-update.js";
import type { Bindings, Variables } from "../types/bindings";

const MIN_CLI_VERSION = "0.6.4";

/**
 * The command every refusal below ends with. The Worker cannot know how a client was installed,
 * so it names the global Bun command, the one the shared declaration gives an unrecognized
 * installation.
 */
const UPDATE_COMMAND = cliUpdateCommand("bun");

/**
 * Parse a semver string into comparable parts.
 * Returns null for unparseable versions. Accepts extra parts (only first 3 used).
 */
function parseSemver(v: string): [number, number, number] | null {
  const clean = v.replace(/^v/, "").split("-")[0];
  const parts = clean.split(".").map(Number);
  if (parts.length < 3 || parts.some(Number.isNaN)) return null;
  return [parts[0], parts[1], parts[2]];
}

function isVersionBelow(version: string, minimum: string): boolean | null {
  const v = parseSemver(version);
  const m = parseSemver(minimum);
  if (!v || !m) return null;
  if (v[0] !== m[0]) return v[0] < m[0];
  if (v[1] !== m[1]) return v[1] < m[1];
  return v[2] < m[2];
}

/**
 * Middleware that checks the X-CLI-Version header.
 * Returns 426 Upgrade Required if the CLI is too old.
 * Apply selectively to routes that require a minimum CLI version.
 */
export const cliVersionGuard = async (
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  next: Next,
) => {
  const refusal = refuseOldCli(c, MIN_CLI_VERSION);
  if (refusal) return refusal;
  await next();
};

/**
 * The refusal of a client older than `minimum`, or null when it may go on. For a route whose minimum
 * depends on what it is asked for, which a middleware cannot know; {@link cliVersionGuard} is this at
 * the global minimum.
 */
export function refuseOldCli(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  minimum: string,
): Response | null {
  // Web-session (cookie) requests come from the dashboard's upload flow.
  // The browser fetches current site code on every page load, so it can
  // never be version-stale the way an installed CLI binary can, and it
  // sends no X-CLI-Version header. Only bearer-token (CLI) clients are
  // subject to the minimum-version gate.
  if (c.get("authMethod") === "cookie") return null;

  const cliVersion = c.req.header("X-CLI-Version");

  if (!cliVersion) {
    return c.json(
      {
        error: "CLI version too old",
        message: `This operation requires NEMAR CLI v${minimum} or newer. Run: ${UPDATE_COMMAND}`,
        minimum_version: minimum,
      },
      426,
    );
  }

  const result = isVersionBelow(cliVersion, minimum);

  if (result === null) {
    return c.json(
      {
        error: "Invalid CLI version",
        message: `Could not parse CLI version "${cliVersion}". Run: ${UPDATE_COMMAND}`,
        minimum_version: minimum,
        current_version: cliVersion,
      },
      400,
    );
  }

  if (result) {
    return c.json(
      {
        error: "CLI version too old",
        message: `Your CLI version (${cliVersion}) is below the minimum required (${minimum}). Run: ${UPDATE_COMMAND}`,
        minimum_version: minimum,
        current_version: cliVersion,
      },
      426,
    );
  }

  return null;
}
