/**
 * `nemar admin import held`: the held OpenNeuro mirror imports, each with its one cause (epic
 * #2713, #2715, ADR 0157), from `GET /admin/imports/held`.
 *
 *   nemar admin import held           one line per held mirror, longest held first
 *   nemar admin import held --json    the route's answer as it came
 *
 * READ-ONLY. Hours since the snapshot are the 24-hour clock: since the earliest OpenNeuro snapshot
 * NEMAR has seen for the source, printed as `unknown` when none was seen, never as 0 (ADR 0054).
 * EXIT CODES: 0 when the list came back, held mirrors or not; 1 when the request failed.
 */

import chalk from "chalk";
import { Command } from "commander";
import type {
  HeldCause,
  HeldImport,
  HeldImportsResponse,
} from "../../shared/contract/publish-metrics.js";
import { request } from "../lib/api/client.js";
import { errorDetail } from "../lib/api/errors.js";
import { requireAuth } from "../lib/cli-output.js";
import { markReportedExit } from "../lib/debug-log.js";
import { writeJson } from "../lib/json-output.js";

/**
 * Causes the server acknowledges itself on a mirror, as an unacknowledged request carries them only
 * before its evaluation ends (a refusal names another cause). `dates` is left out: it is both what
 * a credited acknowledgment covers and what a refused one is held for.
 */
const SERVER_ACKNOWLEDGED: ReadonlySet<HeldCause> = new Set<HeldCause>([
  "unread-format",
  "image-or-document",
]);

function hours(v: number | null | undefined): string {
  return v == null ? "unknown" : `${v} h`;
}

/** What is left to happen, and the word behind the cause, in a few words. */
function note(h: HeldImport): string {
  const parts: string[] = [];
  if (h.acknowledged_automatically) parts.push("acknowledged by the server");
  else if (h.acknowledged) parts.push("acknowledged");
  else if (h.status === "requested" && SERVER_ACKNOWLEDGED.has(h.cause)) {
    parts.push("server to acknowledge");
  }
  if (h.held_detail) parts.push(h.held_detail);
  return parts.join("; ");
}

/** The list as lines, without color codes decided here (chalk honors NO_COLOR). */
export function renderHeldImports(r: HeldImportsResponse): string[] {
  if (r.held.length === 0) return [chalk.green("No OpenNeuro mirror is held.")];
  const lines = [
    chalk.bold(`Held OpenNeuro mirrors: ${r.held.length}`),
    chalk.dim(
      `  ${"dataset".padEnd(9)} ${"request".padStart(7)} ${"cause".padEnd(17)} ${"held".padStart(10)} ${"snapshot".padStart(10)}  status`,
    ),
  ];
  for (const h of r.held) {
    const extra = note(h);
    lines.push(
      `  ${h.dataset_id.padEnd(9)} ${String(h.request_id).padStart(7)} ${h.cause.padEnd(17)} ${hours(h.hours_held).padStart(10)} ${hours(h.hours_since_snapshot).padStart(10)}  ${h.status}${extra ? chalk.dim(` (${extra})`) : ""}`,
    );
  }
  return lines;
}

export const importHeldCommand = new Command("held")
  .description("The held OpenNeuro mirror imports, with each one's cause and hours held")
  .option("--json", "Output the route's JSON as it came")
  .action(async (options: { json?: boolean }) => {
    requireAuth();
    let res: HeldImportsResponse;
    try {
      res = await request<HeldImportsResponse>("/admin/imports/held", {}, true);
    } catch (err) {
      console.error(chalk.red(`Held imports failed: ${errorDetail(err)}`));
      process.exitCode = 1;
      markReportedExit();
      return;
    }
    if (options.json) {
      await writeJson(res, 2);
      return;
    }
    console.log();
    for (const line of renderHeldImports(res)) console.log(line);
  });
