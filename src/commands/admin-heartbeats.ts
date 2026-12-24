import { Command } from "commander";
import { failWith, requireSignedIn } from "../lib/admin-command.js";
import { request } from "../lib/api/client.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

interface HeartbeatLedger {
  jobs: {
    id: string;
    status: string;
    source: string;
    row: { last_ok_at: string | null; last_outcome: string | null; updated_at: string } | null;
  }[];
  ticks: {
    cron: string;
    started_at: string;
    d1_calls: number | null;
    d1_statements: number | null;
  }[];
  credentials: { state: string }[];
  credential_counts?: Record<string, number>;
}

function printLedger(ledger: HeartbeatLedger, lateOnly: boolean): void {
  const jobs = lateOnly
    ? ledger.jobs.filter(
        ({ status }) => status === "late" || status === "failing" || status === "unreadable",
      )
    : ledger.jobs;
  console.log("Jobs (UTC)");
  if (jobs.length === 0)
    console.log(lateOnly ? "  No late, failing or never reported jobs." : "  No jobs.");
  for (const { id, source, status, row } of jobs) {
    const pulled = source === "github" ? `  pulled: ${plain(row?.updated_at) || "never"}` : "";
    console.log(
      `  ${plain(id)}  ${plain(status)}  last ok: ${plain(row?.last_ok_at) || "never"}  last outcome: ${plain(row?.last_outcome) || "none"}${pulled}`,
    );
  }

  console.log("\nRecent ticks (UTC)");
  if (ledger.ticks.length === 0) console.log("  No tick runs recorded.");
  for (const tick of ledger.ticks) {
    console.log(
      `  ${plain(tick.started_at)}  ${plain(tick.cron)}  D1 calls: ${tick.d1_calls ?? "unknown"}  D1 statements: ${tick.d1_statements ?? "unknown"}`,
    );
  }

  console.log("\nCredential states");
  // Older Workers provide the same states as individual rows.
  const counts = new Map(
    Object.entries(
      ledger.credential_counts ?? { ok: 0, expiring: 0, expired: 0, rejected: 0, no_expiry: 0 },
    ),
  );
  if (ledger.credential_counts === undefined) {
    for (const { state } of ledger.credentials) counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  if (ledger.credentials.length === 0) console.log("  No credential states recorded.");
  for (const [state, count] of counts) console.log(`  ${plain(state)}: ${count}`);
}

/** Read the administrator view from "Every scheduled job reports to one heartbeat ledger". */
export const heartbeatsCommand = new Command("heartbeats").description(
  "Scheduled job heartbeat ledger",
);

heartbeatsCommand
  .command("list")
  .description("Read scheduled job heartbeats, tick D1 counts, and credential states")
  .option("--json", "Print the ledger as returned by the API")
  .option("--late", "Show only jobs that are late, failing or never reported in text output")
  .addHelpText("after", "\nExit codes: 0 when the ledger was read; 1 on failure.")
  .action(async (options: { json?: boolean; late?: boolean }) => {
    const json = options.json === true;
    if (!requireSignedIn()) return;
    try {
      const ledger = await request<HeartbeatLedger>("/admin/heartbeats", { method: "GET" }, true);
      if (json) await writeJson(ledger, 2);
      else printLedger(ledger, options.late === true);
    } catch (error) {
      failWith(error, null, "Failed to read the heartbeat ledger", undefined, { json: true });
    }
  });
