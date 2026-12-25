/**
 * `nemar admin mesh`: the local MeSH mirror NEMAR validates keywords against.
 *
 *   nemar admin mesh status [--json]            the served release, a load in progress, the last
 *                                               check, the newest file seen, and freshness
 *   nemar admin mesh sync [--force] [--json]    run sync steps until one ends the sync
 *
 * A sync step is one bounded unit of work on the Worker (`POST /admin/mesh/sync`): load one chunk
 * of the yearly file, purge part of an old release, or check NLM for a new file. `sync` calls it
 * until a step that ends the sync, at most {@link MAX_SYNC_STEPS} times, printing one line per step.
 * `--force` makes the next check run now and load NLM's file even when it is the one served or one
 * refused before. A step loads a chunk or purges before it checks, so `force` is sent with every
 * step until one answers a check's outcome ({@link isCheckOutcome}), and never after it: the steps
 * after that check continue the load it started.
 */

import { Command } from "commander";
import { failMessage, failWith, requireSignedIn, say } from "../lib/admin-command.js";
import {
  type MeshReleaseView,
  type MeshStatusResponse,
  type MeshSyncStepResponse,
  getMeshStatus,
  postMeshSyncStep,
} from "../lib/api/admin.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

/**
 * The most steps one `sync` runs. A full yearly file is about 8 chunk steps, and purging a retired
 * release roughly 15 to 20 (its terms go 20,000 at a time).
 */
export const MAX_SYNC_STEPS = 200;

/** Steps after which another step would do nothing new, so `sync` stops. */
export const ENDING_STEPS: ReadonlySet<string> = new Set([
  "idle",
  "checked_unchanged",
  "activated",
  "activation_refused",
  "abandoned",
  "failed",
  // A refused file stays refused until it changes or a sync is forced; stepping on would only
  // repeat the same check.
  "skipped_refused",
]);
/** Ending steps that leave the mirror as it should be: exit 0. */
export const SUCCESS_STEPS: ReadonlySet<string> = new Set([
  "idle",
  "checked_unchanged",
  "activated",
]);
/**
 * Steps that leave more work for the next one (a load or a purge goes on), so `sync` steps again.
 * Every step the Worker can answer is in exactly one of this set and {@link ENDING_STEPS}.
 */
export const CONTINUING_STEPS: ReadonlySet<string> = new Set([
  "loaded_chunk",
  "purged",
  "load_started",
]);

/**
 * Whether a step was a check: only a check answers these, or fails without naming a release. Up
 * to the first one, a forced sync keeps asking for the check it has not had yet.
 */
export function isCheckOutcome(r: Pick<MeshSyncStepResponse, "step" | "generation">): boolean {
  if (r.step === "failed") return r.generation === undefined;
  return (
    r.step === "load_started" || r.step === "checked_unchanged" || r.step === "skipped_refused"
  );
}

const n = (v: number) => v.toLocaleString("en-US");
const orNone = (v: string | null | undefined) => (v ? plain(v) : "none");

function releaseLine(r: MeshReleaseView): string {
  return `desc${r.meshYear}.gz, release ${r.generation} (Last-Modified ${orNone(r.sourceLastModified)}, ETag ${orNone(r.sourceEtag)})`;
}

function printStatus(res: MeshStatusResponse): void {
  const { state, freshness } = res;
  const reasons = freshness.reasons.length > 0 ? ` (${freshness.reasons.join(", ")})` : "";
  console.log(`Freshness: ${freshness.status}${reasons}`);
  const a = state.active;
  console.log(
    a
      ? `Active: ${releaseLine(a)}; ${n(a.descriptorCount)} descriptors, ${n(a.termCount)} terms; activated at ${orNone(a.activatedAt)}`
      : "Active: none",
  );
  if (state.orphanedActive) {
    console.log(`Marked active without rows (not served): ${releaseLine(state.orphanedActive)}`);
  }
  const l = state.loading;
  console.log(
    l
      ? `Loading: ${releaseLine(l)}; cursor ${n(l.cursor)}, started at ${l.startedAt}${l.lastError ? `; last error: ${plain(l.lastError)}` : ""}`
      : "Loading: none",
  );
  for (const u of state.unpurged) {
    console.log(
      `Awaiting purge: ${releaseLine(u)}, ${u.state}${u.lastError ? ` (${plain(u.lastError)})` : ""}`,
    );
  }
  const s = state.sync;
  const outcome =
    s.lastCheckAt === null ? "" : s.lastCheckError ? `failed: ${plain(s.lastCheckError)}` : "ok";
  console.log(
    s.lastCheckAt === null
      ? "Last check: never"
      : `Last check: ${s.lastCheckAt}, ${outcome}; last success ${orNone(s.lastCheckOkAt)}`,
  );
  const seen = s.newestSeen;
  console.log(
    seen
      ? `Newest file seen: desc${seen.year}.gz (Last-Modified ${orNone(seen.lastModified)}, ETag ${orNone(seen.etag)}), first seen ${orNone(seen.at)}`
      : "Newest file seen: none",
  );
  const refused = s.refused;
  if (refused) {
    console.log(
      `Refused: desc${refused.year}.gz (Last-Modified ${orNone(refused.lastModified)}, ETag ${orNone(refused.etag)}): ${orNone(refused.reason)} at ${orNone(refused.at)}`,
    );
  }
}

function stepLine(i: number, r: MeshSyncStepResponse): string {
  const generation = r.generation === undefined ? "-" : String(r.generation);
  const cursor = r.state.loading ? n(r.state.loading.cursor) : "-";
  return `${i}. ${r.step}  release ${generation}  cursor ${cursor}  ${plain(r.detail)}`;
}

const statusCommand = new Command("status")
  .description("Show the MeSH mirror: served release, load in progress, last check, freshness")
  .option("--json", "Print the state as JSON")
  .action(async (options: { json?: boolean }) => {
    const json = options.json === true;
    if (!requireSignedIn()) return;
    let res: MeshStatusResponse;
    try {
      res = await getMeshStatus();
    } catch (err) {
      failWith(err, null, "Failed to read the MeSH mirror's state", undefined, { json });
      return;
    }
    if (json) await writeJson(res, 2);
    else printStatus(res);
  });

const syncCommand = new Command("sync")
  .description("Run MeSH mirror sync steps until the sync ends (one line per step)")
  .option("--force", "Check NLM now and load its file even if it is served or was refused")
  .option("--json", "Print the steps as JSON")
  .addHelpText(
    "after",
    `
Each step is one request; the loop stops at idle, checked_unchanged, activated, activation_refused,
abandoned, skipped_refused or failed, or after ${MAX_SYNC_STEPS} steps.
With --force, every step asks for a forced check until one step is a check (load_started,
checked_unchanged, skipped_refused, or failed without a release); later steps do not.

Exit codes: 0 when the last step is idle, checked_unchanged or activated; 1 otherwise.`,
  )
  .action(async (options: { force?: boolean; json?: boolean }) => {
    const json = options.json === true;
    const out = say(json);
    if (!requireSignedIn()) return;
    const steps: MeshSyncStepResponse[] = [];
    let last: MeshSyncStepResponse | null = null;
    const printJson = async () => {
      if (!json) return;
      const summary = steps.map(({ step, detail, generation }) => ({ step, detail, generation }));
      await writeJson({ steps: summary, state: last?.state ?? null }, 2);
    };
    let force = options.force === true;
    for (let i = 1; i <= MAX_SYNC_STEPS; i++) {
      try {
        last = await postMeshSyncStep(force);
      } catch (err) {
        await printJson();
        failWith(err, null, `Sync step ${i} failed`, undefined, { json });
        return;
      }
      steps.push(last);
      if (isCheckOutcome(last)) force = false;
      out(stepLine(i, last));
      if (ENDING_STEPS.has(last.step)) break;
    }
    await printJson();
    if (last && SUCCESS_STEPS.has(last.step)) return;
    if (last && !ENDING_STEPS.has(last.step)) {
      failMessage(
        `The sync did not end within ${MAX_SYNC_STEPS} steps; run it again to continue.`,
        {
          json,
          answered: true,
        },
      );
      return;
    }
    failMessage(`The sync stopped at ${last?.step ?? "no step"}.`, { json, answered: true });
  });

export const meshCommand = new Command("mesh")
  .description("The local MeSH mirror: its state, and syncing it with NLM's yearly file")
  .addCommand(statusCommand)
  .addCommand(syncCommand);
