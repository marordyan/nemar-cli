/**
 * `nemar admin compute derivatives`: an administrator reads and raises the derivative store (portable compute,
 * card V1b; ADR 0123; plan D14).
 *
 *   nemar admin compute derivatives list [--dataset <id>] [--limit <n>] [--json]
 *   nemar admin compute derivatives show <key> [--json]
 *   nemar admin compute derivatives promote <key> [--to catalog|published] [--json]
 *   nemar admin compute derivatives sync [--max-objects <n>] [--dataset <id>]... [--json]
 *   nemar admin compute derivatives takedown <key> --category <c> [--reference <ref>] [--yes] [--json]
 *   nemar admin compute derivatives relocate <key> [--until-done] [--json]
 *
 * A finished pipeline job's product is copied, server side, into a private bucket under a key that names what
 * the job read; this command lists those derivatives, shows one with its description, raises its retention
 * class one step, and runs one bounded pass of the store (which is what the production cron does daily, and
 * the only way a staging or local Worker advances it). Raising to `published` is the OWNER's alone, and so is
 * `takedown`, which dates one derivative now so the next daily pass ends it (ADR 0174 decision 2); the Worker
 * decides both from the key's role, never this command. `relocate` moves one stored derivative from
 * `d/<key>/` in the private derivative bucket into its folder of the public store (plan derivative-store-direct
 * card D3), a bounded step a call; a derivative still under `d/<key>/` is never promoted. Nothing here lowers a
 * class, mints a DOI or reads an object's bytes. Every command takes `--json` (standard output stays pure JSON) and
 * exits 1 on any failure, and a Worker whose store is not bound answers `derivatives_unavailable`.
 */

import { Command } from "commander";
import { z } from "zod";
import {
  DERIVATIVE_TAKEDOWN_CATEGORIES,
  DERIVATIVE_TAKEDOWN_REFERENCE_RE,
  DerivativeSyncResponseSchema,
  type DerivativeTakedownCategory,
} from "../../shared/contract/compute-admin.js";
import { COMPUTE_DATASET_ID_RE } from "../../shared/contract/compute.js";
import { partialDerivativeText } from "../../shared/contract/derivatives.js";
import { failMessage, failWith, requireSignedIn } from "../lib/admin-command.js";
import { request } from "../lib/api/client.js";
import {
  computeRefusalCode,
  relocateComputeDerivative,
  takedownComputeDerivative,
} from "../lib/api/compute.js";
import { ApiError } from "../lib/api/errors.js";
import { YES_DESCRIPTION, YES_OPTION, confirm } from "../lib/confirm.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

/** The most datasets one sync may name: the Worker's `DERIVATIVE_SYNC_DATASETS_MAX`, which it enforces. */
const SYNC_DATASETS_MAX = 50;

/** The most objects one sync may be asked to copy: the Worker's `DERIVATIVE_MAX_OBJECTS`, which it enforces. */
const MAX_OBJECTS = 150;

/**
 * The most relocation calls `--until-done` makes: the largest legacy row (4,205 files, 150 a call) needs about
 * 30 to copy and a few to clean, so 200 is room and a bound.
 */
export const RELOCATE_MAX_CALLS = 200;

/** The pause before `--until-done` asks once more after a 503 (`relocate_unavailable`), in milliseconds. */
export const RELOCATE_RETRY_PAUSE_MS = 2000;

/**
 * One relocation call; under `--until-done` a 503 (a store or the bucket policy could not be reached) is asked once
 * more after a short pause, and a second one is the answer.
 */
async function relocateOnce(key: string, retry: boolean) {
  try {
    return await relocateComputeDerivative(key);
  } catch (err) {
    if (!retry || !(err instanceof ApiError) || err.statusCode !== 503) throw err;
    await new Promise((resolve) => setTimeout(resolve, RELOCATE_RETRY_PAUSE_MS));
    return relocateComputeDerivative(key);
  }
}

const say = (line: string): void => console.log(line);

/** A fixed word or a number from the Worker, made plain before it reaches a terminal. */
const word = (value: string | number | null): string => plain(value === null ? "-" : String(value));

const KEY_RE = /^[0-9a-f]{64}$/;

/** What the Worker's answers must hold; any other key it adds is kept and shown. */
const RowSchema = z
  .object({
    key: z.string(),
    dataset_id: z.string(),
    version: z.string(),
    recipe: z.string(),
    recipe_version: z.string(),
    input: z.string(),
    profile: z.string(),
    state: z.string(),
    retention: z.string(),
    failure: z.string().nullable(),
    copied: z.number(),
    object_count: z.number(),
    bytes: z.number(),
    created_at: z.string(),
    stored_at: z.string().nullable(),
    superseded_at: z.string().nullable(),
    expires_at: z.string().nullable(),
    doi: z.string().nullable(),
    /** Absent from a Worker older than the field (ADR 0123, amendment 2026-12-04). */
    unread_stores: z.number().int().nullable().optional(),
    /** Where the derivative's files are; absent from a Worker older than the field. */
    location: z.string().nullable().optional(),
    /** `legacy` (under d/<key>/) or `folder` (card D3); absent from a Worker older than the field. */
    layout: z.string().optional(),
  })
  .passthrough();

type Row = z.infer<typeof RowSchema>;

const ListSchema = z.object({ derivatives: z.array(RowSchema) }).passthrough();
const ShowSchema = z.object({ derivative: RowSchema, description: z.unknown() }).passthrough();
const PromoteSchema = z
  .object({ ok: z.literal(true), derivative: RowSchema, parents: z.array(z.string()).optional() })
  .passthrough();
const get = <T>(path: string, schema: z.ZodType<T>): Promise<T> => request(path, {}, true, schema);

const post = <T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> =>
  request(path, { method: "POST", body: JSON.stringify(body) }, true, schema);

/** A whole number option within bounds, or null after saying why (exit 1). */
function wholeNumber(
  raw: string,
  name: string,
  min: number,
  max: number,
  json: boolean,
): number | null {
  if (/^[0-9]{1,9}$/.test(raw)) {
    const value = Number(raw);
    if (value >= min && value <= max) return value;
  }
  failMessage(`${name} is a whole number from ${min} to ${max}.`, { json, answered: true });
  return null;
}

/** The Worker's own refusal, with its word, or the failure of the request. */
function failRequest(err: unknown, json: boolean, what: string): void {
  const refusal = computeRefusalCode(err);
  if (refusal && err instanceof Error) {
    failMessage(`${err.message} (${word(refusal.code)})`, { json, answered: true });
    return;
  }
  failWith(err, null, what, undefined, { json });
}

function rowLine(r: Row): string {
  const stored = r.state === "copying" ? ` ${r.copied}/${r.object_count}` : "";
  const expires = r.expires_at === null ? "" : ` expires ${word(r.expires_at)}`;
  const failure = r.failure === null ? "" : ` ${word(r.failure)}`;
  const partial =
    typeof r.unread_stores === "number" && r.unread_stores > 0
      ? `  ${partialDerivativeText(r.unread_stores)}`
      : "";
  return (
    `${word(r.key)}  ${word(r.dataset_id)} ${word(r.version)} ${word(r.recipe)} ${word(r.recipe_version)} ` +
    `${word(r.input)}  ${word(r.retention)}  ${word(r.state)}${stored}${failure}${expires}${partial}`
  );
}

const LIST_HELP = `
Lists derivatives of the store, newest first: the key (a name, not a secret), the dataset and version, the
recipe and its version, the input, the retention class (canary, catalog, published), the state (copying,
stored, failed, expired) and, when the row has one, the date it expires. A partial derivative, made by a
run that could not read some of the dataset's stores, says so and how many it lacks.

  --dataset <id>  only this dataset's derivatives
  --limit <n>     how many (default 50, at most 200)

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the list was printed.
  1  an option is wrong, or the Worker refused (derivatives_unavailable while the store is not bound) or could not be reached.`;

const SHOW_HELP = `
Shows one derivative: its row and, once it is stored, its description (derivative.json: the key text, what
generated it, the source dataset and version with its DOI when it has one, the profile and the citation).
The bytes of its files are never shown.

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  it was printed.
  1  the key is wrong or unknown, or the Worker refused or could not be reached.`;

const PROMOTE_HELP = `
Raises a derivative's retention class one step, and never lowers one:

  --to catalog    (the default) a stored canary becomes catalog: it is kept until a later catalog derivative
                  of the same dataset, recipe, input and profile is promoted, and the earlier ones are then
                  marked superseded: in production they are kept, and in every other environment they
                  expire 30 days after
  --to published  a stored catalog derivative becomes published, which never expires and is never deleted by
                  code, and which NOTHING can lower (the database refuses it too). ONLY AN OWNER may do
                  this (owner_only otherwise), and the command asks first (-y, --yes skips the question).
                  It makes no DOI: a DOI is a separate, owner-only action that does not exist yet

A derivative made from another (an ICA derivative from its floor) is raised WITH its parents: every
ancestor it names is raised to at least the same class, so publishing a child publishes its parents too,
which cannot be undone either. The raised parents are printed. A parent that cannot be raised (missing,
expired, failed, no longer eligible or still under d/<key>/) refuses the whole promotion with
parent_not_promotable, its reason and the parent's key, and nothing is changed.

A derivative whose files are still under d/<key>/ in the private derivative bucket (its layout is legacy) is
never raised (legacy_location): move it into the public store first with relocate.

A partial derivative (made by a run that could not read some of the dataset's stores) is not raised to
catalog over a catalog derivative of the same dataset, recipe, input and profile that read every store,
because that one would be superseded (partial_supersedes_whole). --allow-partial raises it anyway.

Admin or owner for catalog; owner for published. --json prints the Worker's answer as it is.

Exit codes:
  0  the derivative was raised.
  1  the key is wrong or unknown, the class is refused (not_promotable, legacy_location, owner_only,
     parent_not_promotable), the question was not answered yes, or the Worker could not be reached.`;

const SYNC_HELP = `
Runs one bounded pass of the store: marks what is due expired and deletes its objects (a published derivative is
never touched), decides the succeeded pipeline stamps that have no derivative (a stamp that fails a check of
ADR 0123 is skipped and counted under its word), and copies at most --max-objects objects server side from
the results bucket. A product a job uploaded straight into the public store is not copied: its files are
checked by size and SHA-256 where they are, and a job whose upload addresses can still write is counted as
awaiting addresses and keyed about 75 minutes after its last address was signed. Such a product that never
becomes a stored derivative is deleted 7 days after its job ended, once its fate is decided; one that no pass has
examined is never deleted, only counted as undecided. A deleted dataset's derivatives are purged, every version, but
the folders of its published derivatives; the purge line says how many deleted datasets still owe one and how many
objects this pass purged. The orphans line says how many folders this pass deleted, how many wait (the whole
backlog of decided folders, of any age), how many of those are overdue (their job ended 7 days ago or more and no
pass has finished them) and how many products are undecided. The production cron runs
the same pass once a day with 100; a development or staging Worker advances only through this command.

  --max-objects <n>  objects copied or checked at most (default 100, at most 150); deleting has a bound of its own
  --dataset <id>     key and store only this dataset; repeat for more (at most 50). Expiry, cleanup, the
                     orphan sweep and the deleted-dataset purge stay global.

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the pass ran (its counts were printed, even when nothing was left to do).
  1  an option is wrong, or the Worker refused (derivatives_unavailable while the store is not bound) or could not be reached.`;

const TAKEDOWN_HELP = `
Takes one derivative down, for good: the OWNER's alone (owner_only otherwise). Its row is dated now and marked
taken down, and the next daily pass of the store marks it expired and deletes its files, as it does a deleted
dataset's derivatives; no later run with the same key brings it back. In production nothing else ends a stored
derivative. It cannot be undone, so the command asks first (-y, --yes skips the question).

  --category <c>     why, one word (required): ${DERIVATIVE_TAKEDOWN_CATEGORIES.join(", ")}
  --reference <ref>  where the full reason lives, such as an issue or ticket id (optional): letters, digits
                     and # : / . _ -, at most 100 characters, no spaces. No free text is sent or kept.

Only a canary or catalog derivative with no DOI that is copying or stored, and not already taken down, is
taken down (not_removable otherwise): a published derivative is never ended by code. --json prints the
Worker's answer as it is.

Exit codes:
  0  the derivative was dated; the next daily pass ends it.
  1  the key, the category or the reference is wrong, the key is unknown, the Worker refused (owner_only,
     not_removable, derivatives_unavailable), the question was not answered yes, or the Worker could not be
     reached.`;

const RELOCATE_HELP = `
Moves one stored derivative from d/<key>/ in the private derivative bucket into its own folder of the public
store, the layout a pipeline product uploaded straight there has. Every file is copied as it is (no byte
changes), checked against the size and SHA-256 its description names, and written; then both descriptions are
written and the row is switched to the folder; then the old objects under d/<key>/ are deleted. A derivative
still under d/<key>/ is never promoted (legacy_location): relocate it first.

Each call takes one bounded step and prints it: copying (some files copied, more to come), switched (every
file in place and the row moved), cleaning (some old objects deleted) or done (nothing left under d/<key>/).

  --until-done  call again until the answer is done, at most ${RELOCATE_MAX_CALLS} calls; a call answered
                relocate_unavailable is asked once more after a short pause

Only one call works on a derivative at a time: another that arrives meanwhile is refused relocate_busy
and changes nothing (a crashed call's hold passes after five minutes).

Refused, with the row unchanged: not_relocatable (only a stored canary or catalog derivative with no DOI, not
taken down, whose files are under d/<key>/), not_eligible (its dataset no longer passes the pipeline rule),
license_carveout_missing (its dataset's license does not permit a public derivative and the bucket policy does
not keep its folder private), runner_facts_unseparated (its recipe version is not listed for the public store),
runner_facts_public (a public file holds a runner fact), relocate_mismatch (a file is not what its description
says), relocate_too_large, relocate_busy, relocate_unavailable (try again; nothing is deleted, and what earlier
calls copied stays until the call is repeated or the derivative ends). Every other refusal of a
derivative still under d/<key>/ deletes what earlier calls had written into its folder, at most 1,000 objects a
call (the answer's deleted and done); a takedown has the daily pass delete the rest.

Admin or owner. --json prints the Worker's answer as it is; with --until-done, a JSON array of every answer, in
order.

Exit codes:
  0  the step was taken (with --until-done: the relocation is done).
  1  the key is wrong or unknown, the Worker refused or could not be reached, or --until-done ran out of calls.`;

export const derivativesCommand = new Command("derivatives").description(
  "Read, raise and take down the derivative store of pipeline products (admin)",
);

derivativesCommand
  .command("list")
  .description("List derivatives, newest first")
  .option("--dataset <id>", "Only this dataset")
  .option("--limit <n>", "How many (default 50, at most 200)")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", LIST_HELP)
  .action(async (o: { dataset?: string; limit?: string; json?: boolean }) => {
    const json = o.json === true;
    if (!requireSignedIn()) return;
    if (o.dataset !== undefined && !COMPUTE_DATASET_ID_RE.test(o.dataset)) {
      failMessage(`"${o.dataset}" is not a dataset id (like nm000104).`, { json, answered: true });
      return;
    }
    const params = new URLSearchParams();
    if (o.dataset !== undefined) params.set("dataset", o.dataset);
    if (o.limit !== undefined) {
      const limit = wholeNumber(o.limit, "--limit", 1, 200, json);
      if (limit === null) return;
      params.set("limit", String(limit));
    }
    try {
      const query = params.toString();
      const res = await get(`/admin/compute/derivatives${query ? `?${query}` : ""}`, ListSchema);
      if (json) {
        await writeJson(res, 2);
        return;
      }
      if (res.derivatives.length === 0) say("No derivatives.");
      for (const r of res.derivatives) say(rowLine(r));
    } catch (err) {
      failRequest(err, json, "Could not list the derivatives.");
    }
  });

derivativesCommand
  .command("show <key>")
  .description("Show one derivative and its description")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", SHOW_HELP)
  .action(async (key: string, o: { json?: boolean }) => {
    const json = o.json === true;
    if (!requireSignedIn()) return;
    if (!KEY_RE.test(key)) {
      failMessage("A derivative key is 64 lowercase hexadecimal digits.", { json, answered: true });
      return;
    }
    try {
      const res = await get(`/admin/compute/derivatives/${key}`, ShowSchema);
      if (json) {
        await writeJson(res, 2);
        return;
      }
      const r = res.derivative;
      say(rowLine(r));
      say(
        `  created ${word(r.created_at)}, stored ${word(r.stored_at)}, ${r.object_count} files, ${r.bytes} bytes`,
      );
      if (r.superseded_at !== null) say(`  superseded ${word(r.superseded_at)}`);
      if (typeof r.location === "string") say(`  location ${plain(r.location)}`);
      if (typeof r.layout === "string") say(`  layout ${word(r.layout)}`);
      const d = res.description as { Citation?: unknown; Description?: unknown } | null;
      if (d && typeof d.Citation === "string") say(`  ${plain(d.Citation)}`);
      if (d && typeof d.Description === "string") say(`  ${plain(d.Description)}`);
      if (!d) say("  (no description yet: it is written when the copy is whole)");
    } catch (err) {
      failRequest(err, json, "Could not read the derivative.");
    }
  });

derivativesCommand
  .command("promote <key>")
  .description("Raise a derivative's retention class one step (published is the owner's)")
  .option("--to <class>", "catalog (the default) or published")
  .option(
    "--allow-partial",
    "Raise a partial derivative even when it supersedes a catalog one that read every store",
  )
  .option(YES_OPTION, YES_DESCRIPTION)
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", PROMOTE_HELP)
  .action(
    async (
      key: string,
      o: { to?: string; yes?: boolean; json?: boolean; allowPartial?: boolean },
    ) => {
      const json = o.json === true;
      if (!requireSignedIn()) return;
      const klass = o.to ?? "catalog";
      if (klass !== "catalog" && klass !== "published") {
        failMessage("--to is catalog or published.", { json, answered: true });
        return;
      }
      if (!KEY_RE.test(key)) {
        failMessage("A derivative key is 64 lowercase hexadecimal digits.", {
          json,
          answered: true,
        });
        return;
      }
      // Nothing can lower a published derivative, and no code ever deletes it: ask before raising to it.
      if (klass === "published") {
        const answer = await confirm(
          `Raise ${key} to published? It will never expire, and nothing can lower it or delete it. Every parent derivative it was made from is published with it, which cannot be undone either.`,
          { yes: o.yes },
        );
        if (answer !== "confirmed") {
          failMessage("Nothing was changed: the question was not answered yes (use --yes).", {
            json,
            answered: true,
          });
          return;
        }
      }
      try {
        const res = await post(
          `/admin/compute/derivatives/${key}/retention`,
          o.allowPartial === true ? { class: klass, allow_partial: true } : { class: klass },
          PromoteSchema,
        );
        if (json) await writeJson(res, 2);
        else {
          say(`raised to ${word(res.derivative.retention)}: ${rowLine(res.derivative)}`);
          for (const parent of res.parents ?? []) {
            say(`  parent raised with it: ${word(parent)}`);
          }
        }
      } catch (err) {
        const refusal = computeRefusalCode(err);
        if (refusal?.code === "parent_not_promotable" && err instanceof ApiError) {
          const body = err.rawBody as Record<string, unknown>;
          const parent = typeof body.parent_key === "string" ? body.parent_key : "unknown";
          failMessage(
            `${err.message} (parent_not_promotable: ${word(refusal.reason ?? "unknown")}, parent ${word(parent)})`,
            { json, answered: true },
          );
          return;
        }
        failRequest(err, json, "Could not raise the derivative.");
      }
    },
  );

derivativesCommand
  .command("sync")
  .description("Run one bounded pass of the store")
  .option("--max-objects <n>", "Objects copied at most (default 100, at most 150)")
  .option(
    "--dataset <id>",
    "Key and store only this dataset (repeatable, at most 50)",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", SYNC_HELP)
  .action(async (o: { maxObjects?: string; dataset?: string[]; json?: boolean }) => {
    const json = o.json === true;
    const body: { max_objects?: number; datasets?: string[] } = {};
    if (o.dataset !== undefined) {
      const bad = o.dataset.find((id) => !COMPUTE_DATASET_ID_RE.test(id));
      if (bad !== undefined) {
        failMessage(`"${plain(bad)}" is not a dataset id (like nm000104).`, {
          json,
          answered: true,
        });
        return;
      }
      const datasets = [...new Set(o.dataset)];
      if (datasets.length > SYNC_DATASETS_MAX) {
        failMessage(`--dataset names at most ${SYNC_DATASETS_MAX} datasets.`, {
          json,
          answered: true,
        });
        return;
      }
      body.datasets = datasets;
    }
    if (!requireSignedIn()) return;
    if (o.maxObjects !== undefined) {
      const n = wholeNumber(o.maxObjects, "--max-objects", 1, MAX_OBJECTS, json);
      if (n === null) return;
      body.max_objects = n;
    }
    try {
      const res = await post("/admin/compute/derivatives/sync", body, DerivativeSyncResponseSchema);
      if (json) {
        await writeJson(res, 2);
        return;
      }
      say(
        `examined ${res.examined}: created ${res.created}, duplicate ${res.duplicate}; ` +
          `copied ${res.copied}, stored ${res.stored}, failed ${res.failed}; ` +
          `expired ${res.expired}, deleted ${res.deleted}; later ${res.later}, errored ${res.errored}`,
      );
      // A Worker from before the direct store sends neither count.
      if (typeof res.awaiting_addresses === "number" || typeof res.verified === "number") {
        say(
          `  direct: verified ${res.verified ?? 0}, awaiting addresses ${res.awaiting_addresses ?? 0}`,
        );
      }
      // The orphan sweep's counts (card D4); a Worker from before it sends none.
      if (
        typeof res.orphans_deleted === "number" ||
        typeof res.orphans_waiting === "number" ||
        typeof res.orphans_overdue === "number" ||
        typeof res.orphans_undecided === "number"
      ) {
        say(
          `  orphans: deleted ${res.orphans_deleted ?? 0}, waiting ${res.orphans_waiting ?? 0}, ` +
            `overdue ${res.orphans_overdue ?? 0}, undecided ${res.orphans_undecided ?? 0}`,
        );
      }
      // The deleted-dataset purge's counts (card D8); a Worker from before it sends neither.
      if (typeof res.datasets_purging === "number" || typeof res.objects_purged === "number") {
        say(
          `  purge: datasets owing ${res.datasets_purging ?? 0}, objects purged ${res.objects_purged ?? 0}`,
        );
      }
      for (const [w, n] of Object.entries(res.derivative_unkeyable)) {
        if (typeof n === "number") say(`  skipped ${n} as ${word(w)}`);
      }
    } catch (err) {
      failRequest(err, json, "Could not run the derivative store.");
    }
  });

derivativesCommand
  .command("takedown <key>")
  .description("Take one derivative down for good: the next daily pass ends it (owner)")
  .requiredOption("--category <c>", `Why, one word: ${DERIVATIVE_TAKEDOWN_CATEGORIES.join(", ")}`)
  .option("--reference <ref>", "Where the full reason lives (an issue or ticket id), no spaces")
  .option(YES_OPTION, YES_DESCRIPTION)
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", TAKEDOWN_HELP)
  .action(
    async (
      key: string,
      o: { category: string; reference?: string; yes?: boolean; json?: boolean },
    ) => {
      const json = o.json === true;
      if (!requireSignedIn()) return;
      if (!KEY_RE.test(key)) {
        failMessage("A derivative key is 64 lowercase hexadecimal digits.", {
          json,
          answered: true,
        });
        return;
      }
      const category = DERIVATIVE_TAKEDOWN_CATEGORIES.find((c) => c === o.category);
      if (category === undefined) {
        failMessage(`--category is one of ${DERIVATIVE_TAKEDOWN_CATEGORIES.join(", ")}.`, {
          json,
          answered: true,
        });
        return;
      }
      if (o.reference !== undefined && !DERIVATIVE_TAKEDOWN_REFERENCE_RE.test(o.reference)) {
        failMessage(
          "--reference is an issue or ticket id: letters, digits and # : / . _ -, at most 100 characters, no spaces.",
          { json, answered: true },
        );
        return;
      }
      const answer = await confirm(
        `Take ${key} down for good? The next daily pass deletes its files, and that cannot be undone.`,
        { yes: o.yes },
      );
      if (answer !== "confirmed") {
        failMessage("Nothing was changed: the question was not answered yes (use --yes).", {
          json,
          answered: true,
        });
        return;
      }
      try {
        const res = await takedownComputeDerivative(
          key,
          category satisfies DerivativeTakedownCategory,
          o.reference,
        );
        if (json) {
          await writeJson(res, 2);
          return;
        }
        const r = res.derivative;
        say(
          `taken down: ${word(r.key)} ${word(r.dataset_id)} ${word(r.retention)} ${word(r.state)}, dated ${word(r.expires_at)}; the next daily pass ends it`,
        );
      } catch (err) {
        failRequest(err, json, "Could not take the derivative down.");
      }
    },
  );

/** One relocation answer as a line: the step and this call's counts. */
function relocateLine(res: {
  step: string;
  files: number;
  at_target: number;
  copied: number;
  skipped: number;
  deleted: number;
}): string {
  return (
    `${word(res.step)}: copied ${res.copied}, skipped ${res.skipped}, at target ${res.at_target}/${res.files}, ` +
    `deleted ${res.deleted}`
  );
}

derivativesCommand
  .command("relocate <key>")
  .description("Move a stored derivative from d/<key>/ into its folder of the public store (admin)")
  .option(
    "--until-done",
    `Call again until the relocation is done (at most ${RELOCATE_MAX_CALLS} calls)`,
  )
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", RELOCATE_HELP)
  .action(async (key: string, o: { untilDone?: boolean; json?: boolean }) => {
    const json = o.json === true;
    if (!requireSignedIn()) return;
    if (!KEY_RE.test(key)) {
      failMessage("A derivative key is 64 lowercase hexadecimal digits.", { json, answered: true });
      return;
    }
    const answers: unknown[] = [];
    try {
      for (let call = 1; ; call++) {
        const res = await relocateOnce(key, o.untilDone === true);
        answers.push(res);
        if (!json) say(relocateLine(res));
        if (o.untilDone !== true || res.step === "done") break;
        if (call >= RELOCATE_MAX_CALLS) {
          if (json) await writeJson(answers, 2);
          failMessage(
            `The relocation is not done after ${RELOCATE_MAX_CALLS} calls; run the command again to go on.`,
            { json, answered: true },
          );
          return;
        }
      }
    } catch (err) {
      if (json && answers.length > 0) await writeJson(answers, 2);
      failRequest(err, json, "Could not relocate the derivative.");
      return;
    }
    if (json) await writeJson(o.untilDone === true ? answers : answers[0], 2);
  });
