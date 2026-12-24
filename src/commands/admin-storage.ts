/**
 * `nemar admin storage`: the public S3 bucket's policy (ADR 0145, amendment of 2026-12-10), and the move of
 * private datasets to `prepublish/` (`admin-storage-migrate.ts`).
 *
 *   nemar admin storage policy rewrite [--dry-run] [--json]
 *   nemar admin storage migrate <id>
 *
 * The bucket is public by default; its policy keeps private every private dataset's prefix and the
 * derivative folder (`<id>/nemar-derivatives/`) of every public dataset whose license tier is `noderiv`
 * or `unknown`. Every policy write rebuilds the derivative entries from the database; `rewrite` rebuilds
 * them on demand, and `--dry-run` says what it would add and remove and the policy's size, writing
 * nothing. Admin or owner. `--json` prints the Worker's answer as it is (standard output stays pure JSON);
 * any failure exits 1.
 */

import { Command } from "commander";
import {
  type StoragePolicyRewriteResponse,
  storagePolicyRewriteResponseSchema,
} from "../../shared/contract/storage-policy.js";
import { failMessage, failWith, requireSignedIn } from "../lib/admin-command.js";
import { request } from "../lib/api/client.js";
import { computeRefusalCode } from "../lib/api/compute.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";
import { storageMigrateCommand } from "./admin-storage-migrate.js";

const REWRITE_HELP = `
Rebuilds the bucket policy's derivative carve-outs from the database: one entry
<id>/nemar-derivatives/* for every public dataset whose license tier is noderiv or unknown, none
for a private dataset (its whole prefix is already private). The private datasets are kept as they
are. Every visibility change and every license-tier change already does this; the command is for
the first write after a deploy, and for a check. It also adds the entry that keeps prepublish/
private (where data that is not published yet is stored) when the live policy lacks it.

  --dry-run  read the policy and the database, print what would change and the policy's size,
             and write nothing
  --json     print the Worker's answer as JSON

The dataset carve-outs come first. When the exact entries do not fit beside them under AWS's
20,480-byte cap, one closed entry (*/nemar-derivatives/*) keeps every derivative folder private in
their place, the answer says closed, and the admins are alerted; the next write that fits restores
the exact entries. Only a policy whose dataset carve-outs and closed entry pass the cap is refused
(policy_full), with the alert, and nothing is written. A bucket with no policy is refused
(no_bucket_policy): a rewrite never creates one. Admin or owner.

Exit codes:
  0  the rewrite ran (or the dry run answered), even when nothing changed.
  1  the Worker refused or could not be reached, or nobody is signed in.`;

function printRewrite(res: StoragePolicyRewriteResponse): void {
  const lead = res.dry_run ? "[dry run] would add" : "added";
  const removed = res.dry_run ? "would remove" : "removed";
  console.log(
    `${lead} ${res.added.length}, ${removed} ${res.removed.length} derivative entries; ` +
      `${res.entries} after, in bucket ${plain(res.bucket)}`,
  );
  if (res.closed) {
    console.log(
      "the exact entries do not fit beside the dataset carve-outs: one closed entry keeps every derivative folder private",
    );
  }
  if (res.adds_prepublish) {
    console.log(
      `${lead} the entry that keeps prepublish/ private, where unpublished datasets are stored`,
    );
  }
  for (const id of res.added) console.log(`  + ${plain(id)}`);
  for (const id of res.removed) console.log(`  - ${plain(id)}`);
  const before = `${res.bytes_before} bytes`;
  const over = res.fits ? "" : " (over the cap: a rewrite would be refused)";
  console.log(
    `policy: ${before} before, ${res.bytes_after} of ${res.cap_bytes} bytes after${over}`,
  );
  if (res.dry_run) console.log("Dry run: nothing was written.");
  else if (!res.written) console.log("Nothing to write: the entries were already current.");
  if (res.audit_written === false) {
    console.log("The policy was written, but its audit row could not be; the Worker logged it.");
  }
}

export const storagePolicyCommand = new Command("policy").description(
  "The public bucket's policy (admin)",
);

storagePolicyCommand
  .command("rewrite")
  .description("Rebuild the policy's derivative carve-outs from the database")
  .option("--dry-run", "Print what would change, write nothing")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", REWRITE_HELP)
  .action(async (o: { dryRun?: boolean; json?: boolean }) => {
    const json = o.json === true;
    if (!requireSignedIn()) return;
    const body = o.dryRun === true ? { dry_run: true } : {};
    try {
      const res = await request(
        "/admin/storage/policy/rewrite",
        { method: "POST", body: JSON.stringify(body), retryTransient: false },
        true,
        storagePolicyRewriteResponseSchema,
      );
      if (json) {
        await writeJson(res, 2);
        return;
      }
      printRewrite(res);
    } catch (err) {
      // The Worker's own refusal (`{ error, code }`): its sentence and its word.
      const refusal = computeRefusalCode(err);
      if (refusal && err instanceof Error) {
        failMessage(`${err.message} (${plain(refusal.code)})`, { json, answered: true });
        return;
      }
      failWith(err, null, "Could not rewrite the bucket policy.", undefined, { json });
    }
  });

export const storageCommand = new Command("storage").description(
  "The public S3 bucket: its policy, and where private datasets are stored (admin)",
);
storageCommand.addCommand(storagePolicyCommand);
storageCommand.addCommand(storageMigrateCommand);
