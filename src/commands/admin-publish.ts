/**
 * `nemar admin dataset publish`: the publication workflow, from the administrator's side.
 *
 *   nemar admin dataset publish list [--all|--<state>|-s <s>] [--search <t>]
 *                                              the publication requests, with the identifier screen
 *   nemar admin dataset publish show <ds>              the automated review of one request (admin-publish-review.ts)
 *   nemar admin dataset publish start <ds> | --all     start the automated review (admin-publish-review.ts)
 *   nemar admin dataset publish next                   the requests that need you, one card each (admin-publish-next.ts)
 *   nemar admin dataset publish approve <ds>           approve and publish (admin-publish-approve.ts)
 *   nemar admin dataset publish deny <ds> [-r <why>]   deny one, mailing the depositor the reason
 *   nemar admin dataset publish screen <ds>            run the identifier screen of a request again
 *   nemar admin dataset publish screen-batch ...       re-screen many requests, paced, one digest (admin-publish-screen-batch.ts)
 *
 * Split out of `admin.ts` (epic #1726, phase 2) so the publication review's commands do not grow
 * a file of ten thousand lines. The group is registered on `datasetGroupCommand` (`nemar admin dataset`, alias `repo`; the old
 * top-level `nemar admin publish` is a hidden stub that points here). `show` and `start` are registered from their own
 * file right after `list`, and `approve` and `next` after `screen`; commander lists a group's
 * subcommands alphabetically, so the order of registration does not show in `--help`.
 */

import { readFileSync } from "node:fs";
import chalk from "chalk";
import { Command } from "commander";
import inquirer from "inquirer";
import ora from "ora";
import { lineageExitCode, lineageLines } from "../../shared/license-lineage.js";
import {
  LICENSE_PERMISSION_EVIDENCE_MAX,
  mailNotSentLines,
} from "../../shared/license-permission.js";
import { DENIAL_REASON_MAX_LENGTH } from "../../shared/publication-limits.js";
import { searchLimitProblem } from "../../shared/publish-list-search.js";
import { RESUBMISSION_NOTE_LABEL } from "../../shared/resubmission-note.js";
import { UPSTREAM_ACK_COPY } from "../../shared/upstream-ack.js";
import { checkedDatasetId, failMessage, failWith, requireSignedIn } from "../lib/admin-command.js";
import { getLicenseLineage } from "../lib/api/admin.js";
import { ApiError } from "../lib/api/errors.js";
import {
  acknowledgeBatch,
  denyPublication,
  dispatchRunOf,
  listPublishRequests,
  readDispatchAfterFailure,
  readDispatchSnapshot,
  recordLicensePermission,
  rerunIdentifierScreen,
  restorePublication,
} from "../lib/api/publish.js";
import {
  type ConfirmOptions,
  NO_DESCRIPTION,
  NO_OPTION,
  YES_DESCRIPTION,
  YES_OPTION,
  confirm,
} from "../lib/confirm.js";
import { markReportedExit } from "../lib/debug-log.js";
import { writeJson } from "../lib/json-output.js";
import { LineReader } from "../lib/prompt-lines.js";
import { readReview } from "../lib/publication-review-approve.js";
import {
  requestStatusLabel,
  reviewListLine,
  screenViewLines,
} from "../lib/publication-review-display.js";
import { needsAdministrator } from "../lib/publication-review-queue.js";
import {
  type ListFilterOptions,
  choseListScope,
  describeListScope,
  resolveListStatuses,
} from "../lib/publish-list-filter.js";
import { plain } from "../lib/terminal-text.js";
import {
  type AckSelection,
  applyEligible,
  dryRun,
  parseIdsFile,
  policyLines,
  resultLines,
} from "../lib/upstream-ack-batch.js";
import { printable, registerApproveCommand, requestNumber } from "./admin-publish-approve.js";
import { registerNextCommand } from "./admin-publish-next.js";
import { registerReviewCommands } from "./admin-publish-review.js";
import { registerScreenBatchCommand } from "./admin-publish-screen-batch.js";

export const publishCommand = new Command("publish").description("Publication workflow management");

publishCommand
  .command("list")
  .description("List publication requests (active ones by default)")
  .option("--all", "Show every request, whatever its state")
  .option("--requested", "Show requests awaiting admin action")
  .option("--approving", "Show requests being processed by the orchestrator")
  .option("--blocked", "Show requests blocked on the depositor")
  .option("--published", "Show published requests")
  .option("--denied", "Show denied requests")
  .option(
    "-s, --status <status>",
    "Show one exact status (requested, approving, blocked, published, denied)",
  )
  .option("--search <text>", "Match dataset ID, requester username or dataset name")
  .option("--needs-me", "Only the requests you can act on now (marked *)")
  .option("--json", "Output the response as JSON instead of the list")
  .addHelpText(
    "after",
    `
Description:
  List publication requests from users. By default only the active ones are
  shown (requested, approving and blocked); the state flags, or -s/--status with
  one status, narrow the list to those states, and --all shows every request.
  Shows dataset ID, status, requesting user, the identifier screen and the
  automated review of each (ADR 0102): its outcome, then the reasons it is not a
  pass, as codes. 'nemar admin dataset publish show <dataset>' says what each one means.

  A * marks a request you can act on now: one waiting for your decision (unless
  it is only waiting for the screen or the review to report), or an approval that
  stopped and can be resumed. It is not marked when it is blocked (the depositor
  acts) or an approval is running.

States:
  requested  - Pending requests awaiting admin action
  approving  - Currently being processed by orchestrator
  blocked    - Held until the depositor fixes something and requests again
  published  - Successfully published datasets
  denied     - Denied requests, with reasons. Also lists the requests their
               depositor withdrew, shown as "withdrawn" (stored as denied).

Search:
  --search matches a substring (case-insensitive for ASCII letters) of the
  dataset ID, the requester's username or the dataset name, within the states being shown.
  An exact dataset ID is listed first.

  --needs-me keeps only the requests marked *, after the states and --search.
  --json prints the response (with --needs-me, the rows it keeps) and nothing else
  on standard output; errors go to standard error.

Examples:
  $ nemar admin dataset publish list                       # Active requests
  $ nemar admin dataset publish list --all                 # Every request
  $ nemar admin dataset publish list --denied              # Denied only
  $ nemar admin dataset publish list -s denied             # Same as --denied
  $ nemar admin dataset publish list --published --denied  # Both states
  $ nemar admin dataset publish list --needs-me            # What is yours to act on
  $ nemar admin dataset publish list --search nm099999 --all   # Look up one dataset, any state`,
  )
  .action(
    async (options: ListFilterOptions & { search?: string; needsMe?: boolean; json?: boolean }) => {
      const json = options.json === true;
      if (!requireSignedIn()) return;

      // The server cannot run a longer pattern (D1's LIKE limit); say so here
      // rather than after a round trip.
      const search = options.search?.trim() || undefined;
      const tooLong = search ? searchLimitProblem(search) : null;
      if (tooLong) {
        // A mistyped argument is the command's answer: on standard error (as under `--json`), exit
        // 1, and no "attach the log" hint.
        console.error(chalk.red(plain(tooLong)));
        process.exitCode = 1;
        markReportedExit();
        return;
      }

      const spinner = json ? null : ora("Fetching publication requests...").start();

      try {
        const result = await listPublishRequests({
          statuses: resolveListStatuses(options),
          search,
        });
        spinner?.stop();

        const rows = options.needsMe ? result.requests.filter(needsAdministrator) : result.requests;
        if (json) {
          await writeJson({ ...result, requests: rows, count: rows.length }, 2);
          return;
        }

        const scope = describeListScope(options);
        if (result.requests.length === 0) {
          const widen = choseListScope(options) ? "" : " Use --all to include every state.";
          console.log(
            chalk.dim(
              `\n  No ${scope} found${search ? ` matching "${plain(search)}"` : ""}.${widen}\n`,
            ),
          );
          return;
        }

        console.log(`\n${chalk.cyan("Publication Requests")} (${rows.length}, ${scope})\n`);
        if (rows.length === 0) console.log(chalk.dim("  No publication request needs you now.\n"));

        for (const req of rows) {
          const statusColor =
            req.status === "published" && !req.unpublished_at
              ? chalk.green
              : req.status === "denied"
                ? chalk.red
                : req.status === "approving"
                  ? chalk.yellow
                  : chalk.white;

          // A request its depositor took back is stored as finished (denied), but an administrator
          // should not read it as a refusal. It is listed wherever `denied` is in scope
          // (`--denied`, `-s denied`, `--all`). It is history: no longer active, so the review
          // never gates it and nothing below marks it.
          const withdrawn = req.status === "denied" && Boolean(req.withdrawn_at);
          // The dataset name and the username are typed by the depositor: an escape sequence in
          // either would run in this administrator's terminal.
          const name = plain(req.dataset_name ?? "");
          // `*` is the CLI's reading of what the Worker said (`needsAdministrator`); an approval
          // that is running says so instead, because it is neither the administrator's nor stopped.
          const mark = needsAdministrator(req)
            ? `  ${chalk.bold.cyan("*")}`
            : req.approval_in_flight === true
              ? `  ${chalk.yellow("(approval running)")}`
              : "";
          console.log(
            `  ${chalk.bold(plain(req.dataset_id))}  ${withdrawn ? chalk.yellow("withdrawn") : (req.unpublished_at ? chalk.yellow : statusColor)(requestStatusLabel(req.status, req.unpublished_at))}  by ${plain(req.requested_by_username)}  ${chalk.dim(plain(req.requested_at))}${name ? `  ${chalk.dim(name)}` : ""}${mark}`,
          );
          // #1408: an anonymous release and a publication reach this list
          // looking identical, and approving the wrong one is not reversible in
          // either direction -- publishing names a depositor who asked to be
          // concealed; releasing anonymously withholds a DOI someone needs.
          if (req.anonymous === 1) {
            console.log(
              `    ${chalk.yellow("! anonymous release:")} ${chalk.dim(
                "repository stays private, DOI stays reserved, depositor is not named",
              )}`,
            );
          }
          // ADR 0139, decision 5: a resubmission carries the depositor's own words. Only the fact
          // is listed, with where to read it; the text is long, theirs, and printed by `show`.
          if (typeof req.resubmission_note === "string" && req.resubmission_note !== "") {
            console.log(
              `    ${chalk.cyan("!")} ${RESUBMISSION_NOTE_LABEL} ${chalk.dim(`(read it: nemar admin dataset publish show ${plain(req.dataset_id)})`)}`,
            );
          }
          // Epic #1610 phase 4: the identifier screen, in the backend's words.
          for (const line of screenViewLines(req.identifier_screen, 4)) console.log(line);
          // ADR 0102: the automated review, in the backend's words; nothing for a request it did
          // not assess.
          const review = reviewListLine(req.publication_review, 4);
          if (review !== null) console.log(review);
          if (req.current_step && req.status === "approving") {
            console.log(
              `    ${chalk.yellow(">")} ${plain(req.current_step).replace(/_/g, " ")}${req.last_error ? chalk.red(` (${plain(req.last_error)})`) : ""}`,
            );
          }
          // Non-blocking pre-screen advisory (#756): a concern for the admin to
          // weigh before approving, NOT a block.
          if (req.prescreen_status === "concern") {
            let reasons: string[] = [];
            try {
              const parsed = JSON.parse(req.prescreen_reasons || "[]");
              if (Array.isArray(parsed))
                reasons = parsed.filter((x) => typeof x === "string").map(plain);
            } catch {
              // malformed -> show the flag without inline reasons
            }
            const summary = reasons.length ? reasons.join("; ") : "see pre-screen";
            console.log(`    ${chalk.yellow("! pre-screen advisory:")} ${chalk.dim(summary)}`);
          }
        }

        const total = result.requests.length;
        const count =
          rows.length === total
            ? `${total} request${total === 1 ? "" : "s"}`
            : `Showing ${rows.length} of ${total} request${total === 1 ? "" : "s"}`;
        // Counted over what is on the screen, so the line cannot disagree with the rows above it.
        const mine = rows.filter(needsAdministrator).length;
        console.log();
        console.log(
          `${count}, ${chalk.bold(String(mine))} you can act on.  ${chalk.dim("nemar admin dataset publish next | show <dataset> | approve <dataset>")}`,
        );
        // Said once, and only when every row says it: a Worker answers for one flag, so a mix would
        // mean an older backend, whose rows carry no summary at all.
        if (result.requests.every((req) => req.publication_review?.enabled === false)) {
          console.log(
            chalk.dim(
              "  The automated review is off on this Worker, so no review gates an approval.",
            ),
          );
        }
        console.log();
      } catch (error) {
        failWith(error, spinner, "Failed to list publication requests", undefined, { json });
      }
    },
  );

registerReviewCommands(publishCommand);

/**
 * The reason for a denial when `--reason` was not given: asked for at a terminal, and read as the
 * first line of standard input when that is a pipe (null when it holds none). Not asked through
 * `inquirer` unless there is a terminal: on a stdin that has ended its prompt dies with an
 * uncatchable ERR_USE_AFTER_CLOSE stack trace, which `confirm()` guards against in the same way.
 */
async function askReason(): Promise<string | null> {
  if (process.stdin.isTTY) {
    const { inputReason } = await inquirer.prompt([
      { type: "input", name: "inputReason", message: "Reason for denial:" },
    ]);
    return typeof inputReason === "string" && inputReason.trim() !== "" ? inputReason : null;
  }
  const reader = new LineReader();
  try {
    const line = await reader.ask("");
    return line !== null && line.trim() !== "" ? line.trim() : null;
  } finally {
    reader.close();
  }
}

publishCommand
  .command("deny")
  .description("Deny a publication request")
  .argument("<dataset-id>", "Dataset ID")
  .option("-r, --reason <reason>", "Reason for denial")
  .option(
    "--request-id <n>",
    "The request this denial is for (default: the one in force); refused if it is not the request in force",
  )
  .option(YES_OPTION, YES_DESCRIPTION)
  .option(NO_OPTION, NO_DESCRIPTION)
  .addHelpText(
    "after",
    `
Description:
  Deny a user's publication request with a specific reason.
  The user will receive an email notification with your reason.

  A clear, actionable reason helps users understand what to fix
  before resubmitting their publication request.

  A request cannot be denied while an approval of it is running, or once an
  approval has run a step that publishes (the dataset may be public): wait for
  the run to end. After a step has published, check the dataset: a blocked
  request waits for its depositor to fix what blocked it; for any other, check
  whether approving it again can finish it, or repair it by hand.

Requirements:
  - Must provide a reason for denial: --reason or, with no --reason, one typed
    at a terminal or the first line of piped input (in a script, pass --reason)
  - Reason will be sent to the user via email (at most 2000 characters)
  - User can fix issues and submit a new request

  The denial is for the request shown in the confirmation: its number is sent,
  and the API refuses the denial when that request was withdrawn, denied or filed
  again since, so a request nobody looked at is never denied in its place.
  --request-id <n> names it yourself (for a script that read the request
  earlier); it is refused here, before anything is sent, when it is not the
  request in force.

Examples:
  $ nemar admin dataset publish deny nm099999 --reason "BIDS validation failing"
  $ nemar admin dataset publish deny nm099999 -r "Dataset incomplete - missing subjects"
  $ nemar admin dataset publish deny nm099999    # Prompts for reason interactively
  $ nemar admin dataset publish deny nm099999 --request-id 42 -r "..."  # Only if request 42 is the one in force`,
  )
  .action(
    async (
      datasetArg: string,
      options: ConfirmOptions & { reason?: string; requestId?: string },
    ) => {
      if (!requireSignedIn()) return;
      const datasetId = checkedDatasetId(datasetArg);
      if (datasetId === null) return;

      // The request number the administrator gave, and a reason the Worker would refuse for its
      // length, are both refused before anything is read or sent.
      const named = options.requestId === undefined ? undefined : requestNumber(options.requestId);
      if (options.requestId !== undefined && named === undefined) {
        console.log(
          chalk.red(
            `--request-id needs a request number (a positive whole number); "${plain(options.requestId)}" is not one.`,
          ),
        );
        process.exitCode = 1;
        markReportedExit();
        return;
      }
      if (!reasonFits(options.reason)) return;

      let reason = options.reason;
      if (!reason) {
        reason = (await askReason()) ?? undefined;
        if (!reason) {
          failMessage("Reason is required", {
            answered: true,
            hint: process.stdin.isTTY
              ? undefined
              : `Pass --reason "<why>"; there is no terminal to ask on and nothing was piped in.`,
          });
          return;
        }
      }

      if (!reasonFits(reason)) return;

      // The request this denial is for: the one in force, as `approve` finds it, named in the
      // question and sent with the denial, so a request withdrawn or denied and filed again since
      // is the Worker's 409 and not denied in its place (#1579, ADR 0105 decision 7). A name that is
      // not the request in force is refused here, before anything is sent. A read that cannot say
      // (no such route, a body this CLI cannot read) names none, and the Worker denies the newest
      // active request, as it always did.
      const read = await readReview(datasetId);
      if (read.kind === "unreadable" && read.refused !== undefined) {
        failWith(printable(read.refused), ora(), "The publication review could not be read");
        return;
      }
      const shown = read.kind === "detail" ? requestNumber(read.detail.request_id) : undefined;
      if (named !== undefined && shown !== undefined && named !== shown) {
        console.log(
          chalk.red(
            `--request-id names request #${named}, but the request in force for ${plain(datasetId)} is #${shown}. Nothing was denied.`,
          ),
        );
        process.exitCode = 1;
        markReportedExit();
        return;
      }
      const requestId = named ?? shown;

      const confirmResult = await confirm(
        `Deny publication of ${datasetId}${requestId === undefined ? "" : ` (request #${requestId})`}?`,
        options,
      );
      if (confirmResult !== "confirmed") {
        console.log(chalk.dim(confirmResult === "declined" ? "Skipped" : "Cancelled"));
        // Nothing was denied, and a script that asked for a denial has to be able to tell. The
        // administrator's own answer is not a crash, so no bug-report hint.
        process.exitCode = 1;
        markReportedExit();
        return;
      }

      const spinner = ora(`Denying publication for ${datasetId}...`).start();

      try {
        await denyPublication(datasetId, reason, requestId);
        spinner.succeed(`Publication denied for ${datasetId}`);
        console.log(chalk.dim("  User has been notified."));
      } catch (error) {
        failWith(error, spinner, "Failed to deny publication");
      }
    },
  );

publishCommand
  .command("restore")
  .description("Restore a denied publication request to waiting for its decision")
  .argument("<dataset-id>", "Dataset ID")
  .option(
    "--request-id <n>",
    "The request this restore is for (default: the newest); refused if it is not the newest",
  )
  .option(YES_OPTION, YES_DESCRIPTION)
  .option(NO_OPTION, NO_DESCRIPTION)
  .addHelpText(
    "after",
    `
Description:
  Reverse a denial: the dataset's newest publication request, denied by an
  administrator or by the automatic denial (ADR 0139), goes back to waiting
  for its decision, and an audit row records who restored it. A request its
  depositor withdrew, or one with a newer request after it, is refused.
  Nobody is mailed; decide the request as usual afterwards.

Examples:
  $ nemar admin dataset publish restore nm099999
  $ nemar admin dataset publish restore nm099999 --request-id 42 --yes`,
  )
  .action(async (datasetArg: string, options: ConfirmOptions & { requestId?: string }) => {
    if (!requireSignedIn()) return;
    const datasetId = checkedDatasetId(datasetArg);
    if (datasetId === null) return;
    const named = options.requestId === undefined ? undefined : requestNumber(options.requestId);
    if (options.requestId !== undefined && named === undefined) {
      console.log(
        chalk.red(
          `--request-id needs a request number (a positive whole number); "${plain(options.requestId)}" is not one.`,
        ),
      );
      process.exitCode = 1;
      markReportedExit();
      return;
    }
    const confirmResult = await confirm(
      `Restore the denied publication request of ${datasetId}${named === undefined ? "" : ` (request #${named})`}?`,
      options,
    );
    if (confirmResult !== "confirmed") {
      console.log(chalk.dim(confirmResult === "declined" ? "Skipped" : "Cancelled"));
      process.exitCode = 1;
      markReportedExit();
      return;
    }
    const spinner = ora(`Restoring the request of ${datasetId}...`).start();
    try {
      const out = await restorePublication(datasetId, named);
      spinner.succeed(`Request #${out.request_id} of ${datasetId} restored`);
      console.log(chalk.dim(`  ${plain(out.message)}`));
    } catch (error) {
      failWith(error, spinner, "Failed to restore the request");
    }
  });

/**
 * Whether a denial reason is short enough for the Worker (`DENIAL_REASON_MAX_LENGTH`), saying so
 * and setting the exit code when it is not; `next` makes the same check before it sends. A missing
 * reason fits: it is asked for next.
 */
function reasonFits(reason: string | undefined): boolean {
  if (reason === undefined || reason.length <= DENIAL_REASON_MAX_LENGTH) return true;
  console.log(
    chalk.red(
      `A denial reason is at most ${DENIAL_REASON_MAX_LENGTH} characters; this one is ${reason.length}. Nothing was sent.`,
    ),
  );
  process.exitCode = 1;
  markReportedExit();
  return false;
}

publishCommand
  .command("screen")
  .description("Re-run the identifier screen of a publication request")
  .argument("<dataset-id>", "Dataset ID")
  .addHelpText(
    "after",
    `
Description:
  Dispatch the identifier screen again for the dataset's active publication
  request (requested or blocked). Use it when the screen did not run, did not
  report, or read a commit that is no longer the repository's main. The admins
  are mailed when it reports, as for a new request.

  A recent screen already in flight is left running. If a response is lost,
  the CLI checks the recorded state before advising you to try again.
  Sandbox (xx) datasets are never screened.

Examples:
  $ nemar admin dataset publish screen nm099999`,
  )
  .action(async (datasetArg: string) => {
    if (!requireSignedIn()) return;
    const datasetId = checkedDatasetId(datasetArg);
    if (datasetId === null) return;
    const spinner = ora(`Re-running the identifier screen for ${datasetId}...`).start();
    const before = await readDispatchSnapshot(datasetId);
    try {
      const result = await rerunIdentifierScreen(datasetId);
      if (result.status === "pending") {
        spinner.succeed(`Identifier screen dispatched for ${datasetId}`);
        console.log(chalk.dim("  The admins are mailed when it reports."));
      } else {
        spinner.warn(`The identifier screen for ${datasetId} could not be started`);
        for (const line of screenViewLines(result.identifier_screen, 2)) console.log(line);
        console.log(
          chalk.dim(
            "  Nothing is running. Run this command again once the cause is fixed; the Worker mails the admins when a screen cannot start.",
          ),
        );
        // The Worker answered 202 but nothing was started: a failure, and the Worker's own answer
        // rather than a crash (ADR 0102, Phase 2 amendment, item 12).
        process.exitCode = 1;
        markReportedExit();
      }
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.statusCode === 409 &&
        error.code === "identifier_screen_pending"
      ) {
        const run = dispatchRunOf(error);
        if (run) {
          spinner.succeed(
            `Identifier screen #${run.id} (${run.state}, started ${plain(run.started_at)}) is already in flight; not started again.`,
          );
          return;
        }
      }
      const detail = await readDispatchAfterFailure(datasetId, error);
      const state = detail?.identifier_screen?.state;
      const dispatchedAt = detail?.identifier_screen_dispatched_at;
      if (
        before?.identifier_screen_dispatched_at !== undefined &&
        dispatchedAt &&
        dispatchedAt !== before.identifier_screen_dispatched_at &&
        state &&
        state !== "error" &&
        state !== "unreported" &&
        state !== "exempt"
      ) {
        spinner.succeed(
          `The earlier request landed. Identifier screen for ${datasetId} is ${state}.`,
        );
        return;
      }
      failWith(error, spinner, "Failed to re-run the identifier screen");
    }
  });

// `nemar admin dataset publish license-lineage <id>` (epic #2182 card D1, ADR 0139 decision 7):
// read-only. It sits in the publish group because ADR 0135 caps `admin dataset` at twelve children.
publishCommand
  .command("license-lineage")
  .description("A dataset's upstream license lineage, computed on demand (read-only)")
  .argument("<dataset-id>", "Dataset ID (e.g., nm000480)")
  .option("--json", "Print the result as one JSON document")
  .addHelpText(
    "after",
    `
Description:
  Reads the dataset's declared upstream sources (SourceDatasets, the
  enrichment's IsDerivedFrom and IsIdenticalTo, the deposit attestation and
  the README) and each source's license record, and prints the outcome with
  its evidence, remedy and docs link. It is the same resolver the depositor
  runs with 'nemar dataset license-check <path>'. Writes nothing.

Exit codes:
  0  compatible, compatible_attribution or compatible_nc
  1  the request failed
  2  any other outcome

Examples:
  $ nemar admin dataset publish license-lineage nm000480
  $ nemar admin dataset publish license-lineage nm000480 --json`,
  )
  .action(async (rawId: string, options: { json?: boolean }) => {
    if (!requireSignedIn()) return;
    const datasetId = checkedDatasetId(rawId, options.json);
    if (!datasetId) return;
    try {
      const result = await getLicenseLineage(datasetId);
      if (options.json) await writeJson(result, 2);
      else {
        console.log(`Dataset: ${result.dataset_id}`);
        for (const line of lineageLines(result)) console.log(line);
      }
      process.exitCode = lineageExitCode(result.outcome);
      // Exit 2 is the outcome (`unresolved`, `needs_permission`, ...), the command's answer: no
      // bug-report prompt (ADR 0142 decision 3). A failed request keeps it unless the Worker answered.
      markReportedExit();
    } catch (error) {
      failWith(error, null, "Failed to read the license lineage", undefined, {
        json: options.json,
      });
    }
  });

// `nemar admin dataset publish license-permission <id>` (epic #2182 card B6; ADR 0139 decision 7,
// amendment of 2026-11-25): record the evidence a depositor sent to support@nemar.org. A dry run
// unless --apply.
publishCommand
  .command("license-permission")
  .description(
    "Record license evidence from a support ticket against a request (dry run unless --apply)",
  )
  .argument("<dataset-id>", "Dataset ID (e.g., nm000480)")
  .requiredOption("--ticket <id>", "The support ticket the evidence arrived on (its number)")
  .requiredOption(
    "--evidence <text>",
    `Your own summary of what was received, at most ${LICENSE_PERMISSION_EVIDENCE_MAX} characters (administrators only)`,
  )
  .option("--request-id <n>", "The request this is for (default: the active one)")
  .option("--apply", "Record the permission (without it, nothing is written)")
  .option("--json", "Print the answer as one JSON document")
  .addHelpText(
    "after",
    `
Description:
  When a request's license lineage needs action, the depositor is asked to
  send evidence from the original authors (or, for data a repository such
  as PhysioNet restricts, from that repository) that they accept this copy
  under the dataset's license, to support@nemar.org. An email chain from the
  authors is acceptable evidence.

  The evidence comes first: a publication request whose lineage needs it is
  refused, and an open one is closed by its review ("closed: license
  evidence needed"), until a permission covers it.

  This command records that evidence against the dataset's active request,
  or, when none is open, against the dataset itself, with its license
  lineage computed now (the inputs its next review reads), so the next
  request is not refused. It is linked to the support ticket. The dry run
  shows the request (or that there is none), the lineage outcome, the target
  license and the sources the permission would name.
  With --apply it records the permission and an audit row together. The
  permission clears the license lineage reason for this request and for
  later requests of the dataset with the same sources and license; it never
  clears another reason, and it never approves.

  The evidence text is stored for administrators only: it is never shown to
  the depositor, never sent to a model, and never printed back.

Examples:
  $ nemar admin dataset publish license-permission nm000480 --ticket 412 --evidence "Authors' email of 2026-11-20 accepts CC BY 4.0 for this copy"
  $ nemar admin dataset publish license-permission nm000480 --ticket 412 --evidence "..." --apply`,
  )
  .action(
    async (
      rawId: string,
      options: {
        ticket: string;
        evidence: string;
        requestId?: string;
        apply?: boolean;
        json?: boolean;
      },
    ) => {
      if (!requireSignedIn()) return;
      const datasetId = checkedDatasetId(rawId, options.json);
      if (!datasetId) return;
      const bad = async (message: string) => {
        if (options.json) await writeJson({ error: message });
        else console.log(chalk.red(message));
        process.exitCode = 1;
        markReportedExit();
      };
      const ticketId = requestNumber(options.ticket);
      if (ticketId === undefined) {
        await bad(
          `--ticket needs a ticket number (a positive whole number); "${plain(options.ticket)}" is not one.`,
        );
        return;
      }
      const named = options.requestId === undefined ? undefined : requestNumber(options.requestId);
      if (options.requestId !== undefined && named === undefined) {
        await bad(
          `--request-id needs a request number (a positive whole number); "${plain(options.requestId)}" is not one.`,
        );
        return;
      }
      const evidence = options.evidence.trim();
      if (evidence === "" || evidence.length > LICENSE_PERMISSION_EVIDENCE_MAX) {
        await bad(
          `--evidence needs 1 to ${LICENSE_PERMISSION_EVIDENCE_MAX} characters; it has ${evidence.length}.`,
        );
        return;
      }
      try {
        const out = await recordLicensePermission(datasetId, {
          ticketId,
          evidence,
          requestId: named,
          apply: options.apply === true,
        });
        if (options.json) {
          await writeJson(out, 2);
          return;
        }
        console.log(
          out.request_id === null
            ? typeof out.open_request_id === "number"
              ? `${chalk.bold(plain(out.dataset_id))}  request ${plain(String(out.open_request_id))} has no reviewed lineage yet: recorded against the dataset, its lineage computed now, which that request's review reads`
              : `${chalk.bold(plain(out.dataset_id))}  no open request: recorded against the dataset, its lineage computed now, for its next request`
            : `${chalk.bold(plain(out.dataset_id))}  request ${plain(String(out.request_id))}, review ${plain(String(out.review_id))}`,
        );
        console.log(`  License lineage: ${plain(out.outcome)}`);
        console.log(`  Target license: ${plain(out.target_license ?? "unknown")}`);
        console.log(`  Sources the permission names (${out.sources.length}):`);
        for (const src of out.sources) {
          const lic = src.license
            ? `${src.license}${src.license_version ? ` ${src.license_version}` : ""}`
            : "unknown";
          console.log(`    - ${plain(src.id)}: ${plain(src.outcome)}; license ${plain(lic)}`);
        }
        console.log(
          `  Ticket: ${plain(String(out.ticket_id))}, "${plain(out.ticket_subject)}" from ${plain(out.ticket_sender)}`,
        );
        if (out.ticket_warning !== null)
          console.log(chalk.yellow(`  ${plain(out.ticket_warning)}`));
        console.log(`  The depositor was asked: ${plain(out.request_line)}`);
        if (out.applied && typeof out.line === "string") console.log(`  ${plain(out.line)}`);
        console.log(out.applied ? chalk.green(plain(out.message)) : chalk.dim(plain(out.message)));
        // Each mail that did not go out, so the person it was for is told by hand.
        if (out.mail !== undefined) {
          for (const line of mailNotSentLines(out.mail))
            console.log(chalk.yellow(`  ${plain(line)}`));
        }
      } catch (error) {
        failWith(error, null, "Failed to record the license permission", undefined, {
          json: options.json,
        });
      }
    },
  );

// `nemar admin dataset publish acknowledge-batch` (epic #2182 card D3; ADR 0086, amendment
// 2026-11-25): one documented act acknowledging the screens of conversions of a public upstream.
publishCommand
  .command("acknowledge-batch")
  .description(
    "Acknowledge the identifier screens of requests converted from a public upstream (dry run unless --apply)",
  )
  .option("--all-requested", "Every request awaiting an administrator")
  .option("--ids <file>", "A file of dataset ids, one per line")
  .option("--apply", "Record the acknowledgments the dry run reports eligible, as your own act")
  .option("--json", "Print the results as one JSON document")
  .addHelpText(
    "after",
    `
Description:
  Reads each selected request's identifier screen, the dataset's license
  lineage and the publication-queue measurement, and reports per request:
  eligible, not_eligible:<reason>, or (with --apply) acknowledged,
  state_moved, or not_recorded:write_failed (nothing written; repeat the run). A request is eligible only when it is a conversion of a
  public, redistributable upstream whose license was read from the source's
  own record, and its screen found nothing but unread formats and image,
  document or tooling files. This command approves nothing itself, BUT an
  acknowledged OpenNeuro mirror (an on dataset) whose import is complete and
  whose data check is recorded is RELEASED FOR PUBLICATION AUTOMATICALLY: the
  server dispatches its approval within 30 minutes, attributed to you.

  The dry run always runs and prints first. With --apply, only what it
  reported eligible is recorded, each with a reason naming the upstream, its
  license and the unread formats, linked to the policy. The acknowledgment
  counts for your own approval only, and for an OpenNeuro mirror it is that
  approval: the mirror is published without a further step. A request that changed after the dry run
  is reported as state_moved and nothing is recorded for it.

  ${UPSTREAM_ACK_COPY["never-acknowledged"].statement}

Examples:
  $ nemar admin dataset publish acknowledge-batch --all-requested
  $ nemar admin dataset publish acknowledge-batch --ids queue.txt --apply`,
  )
  .action(
    async (options: { allRequested?: boolean; ids?: string; apply?: boolean; json?: boolean }) => {
      if (!requireSignedIn()) return;
      if (Boolean(options.allRequested) === Boolean(options.ids)) {
        failMessage(UPSTREAM_ACK_COPY["cli:selection"].statement, {
          json: options.json,
          answered: true,
        });
        return;
      }
      let selection: AckSelection = { all: true };
      if (options.ids) {
        try {
          selection = { ids: parseIdsFile(readFileSync(options.ids, "utf-8")) };
        } catch (error) {
          failMessage(
            `${UPSTREAM_ACK_COPY["cli:ids_unreadable"].statement} ${error instanceof Error ? error.message : String(error)}.`,
            { json: options.json, answered: true },
          );
          return;
        }
      }
      try {
        const dry = await dryRun(acknowledgeBatch, selection);
        const applied = options.apply ? await applyEligible(acknowledgeBatch, dry) : null;
        if (options.json) {
          await writeJson({ dry_run: dry, applied }, 2);
        } else {
          for (const line of resultLines("Dry run:", dry)) console.log(plain(line));
          for (const line of policyLines()) console.log(plain(line));
          if (applied) {
            for (const line of resultLines("Applied:", applied)) console.log(plain(line));
            console.log(
              "An acknowledged OpenNeuro mirror (an on dataset) whose import is complete is released for publication automatically: the server dispatches its approval within 30 minutes, attributed to you (ADR 0156).",
            );
          } else console.log(UPSTREAM_ACK_COPY["cli:nothing_recorded"].statement);
        }
      } catch (error) {
        failWith(error, null, UPSTREAM_ACK_COPY["cli:failed"].statement, undefined, {
          json: options.json,
        });
      }
    },
  );

registerApproveCommand(publishCommand);
registerNextCommand(publishCommand);
registerScreenBatchCommand(publishCommand);
