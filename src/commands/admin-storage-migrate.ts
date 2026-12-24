/**
 * `nemar admin storage migrate`: move one private dataset from its public root to `prepublish/` (ADR 0194, #3323).
 *
 *   nemar admin storage migrate <id>                        what the next step would be; changes nothing
 *   nemar admin storage migrate <id> --apply --confirm <id>
 *   nemar admin storage migrate --list | --remaining
 *
 * The Worker decides and does everything (`backend/src/services/dataset-migration.ts`), in calls of some
 * seconds; this repeats the call while the answer is `more`, prints what it is told, and never waits: a step that
 * has to wait two hours says until when. One dataset a run, and there is no option for all of them.
 */

import { Command } from "commander";
import ora from "ora";
import { formatBytesCli } from "../../shared/bytes.js";
import {
  type StorageMigrationAction,
  type StorageMigrationList,
  type StorageMigrationRequest,
  type StorageMigrationResponse,
  storageMigrationListSchema,
  storageMigrationResponseSchema,
} from "../../shared/contract/storage-migration.js";
import { checkedDatasetId, failMessage, failWith, requireSignedIn } from "../lib/admin-command.js";
import { request } from "../lib/api/client.js";
import { ApiError } from "../lib/api/errors.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

const HELP = `
Moves ONE private dataset, stored at <id>/ behind its own bucket-policy entry, to prepublish/<id>/, where
one entry keeps every unpublished dataset private. Without --apply it changes nothing and says what the next
step would be. It is only for data that will be published.

The steps, each of which --apply goes on to by itself:
  1. check everything, and close the dataset for uploads and publication
  2. two hours later: copy and compare its files, record the new place, open it for uploads again
  3. two hours later: copy what arrived late, and delete the old files, each only when the new one is the same
  4. seven hours after step 2: drop the policy entry, once nothing is left at <id>/
Downloads work all the time. A step that has to wait says until when; run the same command again then.
It can be stopped at any point, and the same command goes on. Once it is done, --apply records the new place
again if a push from an old clone had undone that.

  --apply                         do it; needs --confirm
  --confirm <id>                  the dataset's id once more
  --publication-intended <text>   how the depositor said that it will be published; needed to begin with a
                                  dataset that has no open publication request, and recorded
  --rollback                      take the move back (with --apply; otherwise what that would do). Once more,
                                  seven hours after it is done: whether the copy it left may be deleted
  --drop-entries                  for a dataset that is done but for its policy entry, because dropping it
                                  alone would make the policy larger: drop those of its decade in one write
  --list                          every private dataset at its public root, and why it cannot move if it cannot
  --remaining                     the same, with those whose move is not over: what does not conform yet
  --json                          print the Worker's last answer as JSON

Admin or owner, with an API key. Runbook: .context/sts-policy-canary-runbook.md, sections 15 to 17.

Exit codes:
  0  the Worker answered: the step is done, or waits, or this was no more than a look.
  1  refused or stopped (it says why and what to do), could not be reached, or nobody is signed in.`;

interface Options {
  apply?: boolean;
  confirm?: string;
  publicationIntended?: string;
  rollback?: boolean;
  dropEntries?: boolean;
  list?: boolean;
  remaining?: boolean;
  json?: boolean;
}

/** Calls of one run. A large dataset takes hundreds; the end is a guard against an answer that never changes. */
const MAX_CALLS = 20_000;

const size = (bytes: number | null) => (bytes === null ? "size unknown" : formatBytesCli(bytes));

function printList(list: StorageMigrationList, remaining: boolean): void {
  const rows = list.datasets.filter((d) => remaining || d.step === "public");
  for (const d of rows) {
    const entry =
      d.entry === null
        ? "NO POLICY ENTRY"
        : d.entry === d.dataset_id
          ? "own entry"
          : `inside ${plain(d.entry)}`;
    const parts = [
      size(d.bytes),
      entry,
      d.request === null ? "no open request" : `request ${plain(d.request)}`,
      ...(d.step === "public" ? [] : [`moving: ${plain(d.step)}`]),
      ...(d.stopped === null ? [] : [`stopped: ${plain(d.stopped)}`]),
      ...(d.blocked === null ? [] : [`cannot move: ${plain(d.blocked)}`]),
    ];
    console.log(`${plain(d.dataset_id)}  ${parts.join("; ")}`);
  }
  const bytes = rows.reduce((sum, d) => sum + (d.bytes ?? 0), 0);
  const movable = rows.filter((d) => d.step === "public" && d.blocked === null).length;
  console.log(
    `${rows.length} private dataset(s) not wholly under prepublish/ in ${plain(list.bucket)}, ${formatBytesCli(bytes)} recorded; ${movable} could be moved`,
  );
}

function printAnswer(answer: StorageMigrationResponse): void {
  console.log(`${plain(answer.dataset_id)}: ${plain(answer.message)}`);
  if (answer.archives !== null && answer.archives.files > 0) {
    console.log(
      `Not copied: ${answer.archives.files} archive zip(s), ${formatBytesCli(answer.archives.bytes)}. They are built again when the dataset is published.`,
    );
  }
  if (!answer.executed) console.log("Nothing was changed.");
}

/** Ask, and ask again while there is more to do now. */
async function run(id: string, body: StorageMigrationRequest, json: boolean) {
  const spinner = json || !process.stdout.isTTY ? null : ora(`Moving ${id}`).start();
  try {
    let continuation: string | undefined;
    for (let calls = 0; calls < MAX_CALLS; calls++) {
      const answer = await request(
        `/admin/storage/migrations/${encodeURIComponent(id)}`,
        {
          method: "POST",
          body: JSON.stringify({ ...body, ...(continuation ? { continuation } : {}) }),
          retryTransient: false,
        },
        true,
        storageMigrationResponseSchema,
      );
      // A look asks again only to finish checking files: it does no step that another could follow.
      const goesOn = body.execute === true && body.action !== "drop_entries";
      if (answer.state !== "more" || !(goesOn || answer.continuation !== null)) return answer;
      continuation = answer.continuation ?? undefined;
      if (spinner) spinner.text = plain(answer.message);
    }
    throw new Error(`it is not finished after ${MAX_CALLS} calls; run the command again`);
  } finally {
    spinner?.stop();
  }
}

/** The files a refusal names, which only an administrator is told. */
function filesOf(err: unknown): string[] {
  if (!(err instanceof ApiError)) return [];
  const body = err.rawBody as
    | { key?: unknown; files?: Array<{ key: unknown; because: unknown }> }
    | undefined;
  if (Array.isArray(body?.files)) return body.files.map((f) => `${f.because}: ${f.key}`);
  return typeof body?.key === "string" ? [body.key] : [];
}

export const storageMigrateCommand = new Command("migrate")
  .description("Move one private dataset to prepublish/ (dry run by default)")
  .argument("[dataset-id]", "The dataset to move")
  .option("--apply", "Do the next steps")
  .option("--confirm <id>", "The dataset's id once more")
  .option("--publication-intended <text>", "How the depositor said that it will be published")
  .option("--rollback", "Take the move back")
  .option("--drop-entries", "Drop the policy entries of the moved datasets of its decade")
  .option("--list", "List the private datasets at their public root")
  .option("--remaining", "List every private dataset that is not wholly under prepublish/")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", HELP)
  .action(async (raw: string | undefined, o: Options) => {
    if (!requireSignedIn()) return;
    const json = o.json === true;
    const refuse = (message: string) => failMessage(message, { json, answered: true });
    const lists = o.list === true || o.remaining === true;
    if (lists && (raw !== undefined || o.apply || o.rollback || o.dropEntries)) {
      return refuse("--list and --remaining take no dataset and no other option but --json.");
    }
    if (o.rollback && o.dropEntries) return refuse("Use --rollback or --drop-entries, not both.");
    if (!lists && raw === undefined) {
      return refuse("Name one dataset, or use --list or --remaining.");
    }

    if (lists) {
      try {
        const list = await request(
          "/admin/storage/migrations",
          { method: "GET" },
          true,
          storageMigrationListSchema,
        );
        if (json) await writeJson(list, 2);
        else printList(list, o.remaining === true);
      } catch (err) {
        failWith(err, null, "Could not read the list.", undefined, { json });
      }
      return;
    }

    const id = checkedDatasetId(raw as string, json);
    if (id === null) return;
    if (o.apply && o.confirm !== id) {
      return refuse(`Nothing was done. To do it, repeat the id: --apply --confirm ${id}`);
    }
    const action: StorageMigrationAction = o.rollback
      ? "rollback"
      : o.dropEntries
        ? "drop_entries"
        : "move";
    try {
      const answer = await run(
        id,
        {
          action,
          ...(o.apply ? { execute: true, confirm: id } : {}),
          ...(o.publicationIntended ? { publication_intended: o.publicationIntended } : {}),
        },
        json,
      );
      if (json) await writeJson(answer, 2);
      else printAnswer(answer);
    } catch (err) {
      failWith(err, null, "Could not go on with the move.", undefined, { json });
      const say = json ? console.error : console.log;
      for (const file of filesOf(err)) say(`  ${plain(file)}`);
    }
  });
