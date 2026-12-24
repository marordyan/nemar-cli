/**
 * `nemar admin import metrics`: time to publish and availability of the OpenNeuro mirrors (epic
 * #2713, #2717), from `GET /admin/imports/publish-metrics`.
 *
 *   nemar admin import metrics                 the figures, and every open miss with its cause
 *   nemar admin import metrics --json          the route's answer as it came
 *   nemar admin import metrics --backfill      first read older mirrors' snapshot times
 *
 * READ-ONLY by default. With `--backfill`, the server first reads the snapshot times of up to 50
 * mirrors imported before the measurement from OpenNeuro, and records them.
 *
 * An unknown is printed as `unknown`, never as 0 (ADR 0054). EXIT CODES: 0 when the figures came
 * back, 1 when the request failed. Misses are findings, not failures, so they do not change it.
 */

import chalk from "chalk";
import { Command } from "commander";
import type { PublishMetricsResponse } from "../../shared/contract/publish-metrics.js";
import { request } from "../lib/api/client.js";
import { errorDetail } from "../lib/api/errors.js";
import { requireAuth } from "../lib/cli-output.js";
import { markReportedExit } from "../lib/debug-log.js";
import { writeJson } from "../lib/json-output.js";

/** A number that may be unknown: `== null` also catches a field a backend dropped. */
function n(v: number | null | undefined): string {
  return v == null ? chalk.yellow("unknown") : String(v);
}

function hours(v: number | null | undefined): string {
  return v == null ? chalk.yellow("unknown") : `${v} h`;
}

/** The report as lines, without color codes decided here (chalk honors NO_COLOR). */
export function renderPublishMetrics(m: PublishMetricsResponse): string[] {
  const b = m.first_imports.buckets;
  const a = m.availability;
  const lines = [
    chalk.bold(
      `Time to publish, first imports of the last ${m.window_days} days (target ${m.target_hours} h)`,
    ),
    m.measured_since === null
      ? chalk.yellow(
          "  No discovery scan has recorded a snapshot time yet: every first import is backlog.",
        )
      : chalk.dim(`  Measured since ${m.measured_since}`),
    `  under 6 h: ${n(b.under_6h)}   6 to 24 h: ${n(b["6h_to_24h"])}   over 24 h: ${b.over_24h > 0 ? chalk.red(String(b.over_24h)) : n(b.over_24h)}   unknown: ${n(b.unknown)}`,
    `  median: ${hours(m.first_imports.median_hours)}   p90: ${hours(m.first_imports.p90_hours)}`,
    `  backlog, not timed: ${n(m.first_imports.backlog_published)}   re-pulled versions, not timed: ${n(m.repull_versions)}`,
    "",
  ];
  if (m.open === null) {
    lines.push(chalk.yellow("Open misses: unknown"));
  } else {
    const o = m.open;
    lines.push(
      chalk.bold(`Not public ${m.target_hours} h after the snapshot: ${o.misses.length}`) +
        chalk.dim(
          `   (inside the ${m.target_hours} h: ${o.within_target}, start unknown: ${o.unknown_start})`,
        ),
    );
    const causes = Object.entries(o.misses_by_cause).filter(([, c]) => c > 0);
    if (causes.length > 0) {
      lines.push(`  ${causes.map(([cause, c]) => `${cause}: ${c}`).join("   ")}`);
    }
    for (const x of o.misses) {
      lines.push(
        `  ${x.source_id.padEnd(9)} ${(x.dataset_id ?? "-").padEnd(9)} ${x.tag.padEnd(8)} ${`${x.hours_waiting} h`.padStart(10)}  ${x.cause}${x.backlog ? chalk.dim(" (backlog)") : ""}`,
      );
    }
  }
  lines.push(
    "",
    chalk.bold(`Availability over ${n(a.mirrors)} mirrors`),
    `  complete: ${n(a.complete)}   under 90%: ${n(a.under_90_pct)}   90% or more, incomplete: ${n(a.incomplete_90_pct_or_more)}   unknown: ${n(a.unknown)}`,
    `  bytes present by decile: ${a.pct_bytes_deciles.map((c, i) => `${i * 10}-${i * 10 + 10}%: ${c}`).join("  ")}`,
    `  figures are ${hours(a.generated_at_age_hours.median)} old at the median, ${hours(a.generated_at_age_hours.oldest)} at the oldest`,
  );
  if (m.backfill_error !== null) {
    lines.push("", chalk.yellow(`Snapshot backfill failed: ${m.backfill_error}`));
  } else if (m.backfill !== null) {
    const f = m.backfill;
    lines.push(
      "",
      chalk.dim(
        `Snapshot backfill: asked about ${f.examined} older mirror(s); recorded ${f.recorded}, unknown upstream ${f.unknown}, no answer for ${f.errors} (asked again later)`,
      ),
    );
  }
  return lines;
}

export const importMetricsCommand = new Command("metrics")
  .description("Time to publish and availability of the OpenNeuro mirrors, with every open miss")
  .option("--json", "Output the route's JSON as it came")
  .option("--backfill", "First read up to 50 older mirrors' snapshot times from OpenNeuro")
  .action(async (options: { json?: boolean; backfill?: boolean }) => {
    requireAuth();
    let res: PublishMetricsResponse;
    try {
      res = await request<PublishMetricsResponse>(
        `/admin/imports/publish-metrics${options.backfill ? "?backfill=1" : ""}`,
        {},
        true,
      );
    } catch (err) {
      console.error(chalk.red(`Publish metrics failed: ${errorDetail(err)}`));
      process.exitCode = 1;
      markReportedExit();
      return;
    }
    if (options.json) {
      await writeJson(res, 2);
      return;
    }
    console.log();
    for (const line of renderPublishMetrics(res)) console.log(line);
  });
