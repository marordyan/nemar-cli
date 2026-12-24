import { stripVTControlCharacters } from "node:util";
import { Command } from "commander";
import {
  ComputeCanaryVerdictSchema,
  isPipelineReleaseRefusal,
} from "../../shared/contract/compute-admin.js";
import { sifFileNameForDigest } from "../../shared/contract/compute-launch.js";
import {
  DEFAULT_PIPELINE_RECOMPUTE,
  INVALID_PIPELINE_RECOMPUTE,
  PipelineCanarySettingsSchema,
  PipelineRecomputeSchema,
} from "../../shared/contract/compute.js";
import {
  FIRST_PARTY_SIF_REPOSITORY,
  MANIFEST_V0,
  parseManifest,
} from "../../shared/contract/pipeline-release.js";
import { failMessage, failWith, requireSignedIn, say } from "../lib/admin-command.js";
import {
  admitComputeRelease,
  changeComputeRelease,
  listComputeReleases,
  promoteComputeRelease,
  revokeComputeRelease,
  runComputeReleaseCanary,
  setComputeReleaseCandidate,
  showComputeRelease,
} from "../lib/api/compute.js";
import { ApiError } from "../lib/api/errors.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

const DRY_RUN = "Nothing was written; --apply writes it.";
const RUNNER_PLACEMENT =
  "Place this image on every runner host and confirm the runner doctor shows its signature before a canary or a promote (owner step O7).";
type Options = { json?: boolean; apply?: boolean; note?: string };
type AdmitOptions = Options & { image: string; print: string; release?: string; sif?: string };
type ReleaseObject = Awaited<ReturnType<typeof admitComputeRelease>>["object"];
type Diff = Awaited<ReturnType<typeof promoteComputeRelease>>["diff"];
type Change = Awaited<ReturnType<typeof changeComputeRelease>>;

const terminal = (text: string) => plain(stripVTControlCharacters(text));

function printObject(object: ReleaseObject, placement = false, added?: ReadonlySet<string>): void {
  const { release, flavor, image, manifest_text } = object;
  console.log(terminal(`${release} ${flavor} ${image.digest}`));
  const parsed = parseManifest(object.manifest_format ?? MANIFEST_V0, manifest_text);
  if (parsed.ok) {
    for (const [name, recipe] of Object.entries(parsed.manifest.recipes)) {
      console.log(terminal(`${name} ${recipe.version} (${recipe.engine})`));
      if (added?.has(name)) {
        console.log(terminal(`Inputs: ${recipe.inputs.join(", ")}`));
        for (const { checkpoint, steps } of recipe.checkpoints) {
          console.log(terminal(`${checkpoint}: ${steps.join(", ")}`));
        }
        console.log(
          "New recipe: an administrator's run of one named dataset only, never automatic, products private.",
        );
      }
    }
  }
  if (placement) {
    console.log(terminal(`Image file: ${sifFileNameForDigest(image.digest) ?? "unknown"}`));
    if (object.sif_digest)
      console.log(terminal(`Signed SIF: ${FIRST_PARTY_SIF_REPOSITORY}@${object.sif_digest}`));
    console.log(RUNNER_PLACEMENT);
  }
}

function printDiff(diff: Diff): void {
  if (diff.classification) {
    for (const { recipe, change, class: kind } of diff.classification)
      console.log(terminal(`${recipe}: ${change} changed (${kind})`));
    return;
  }
  for (const { recipe, fields } of diff.changes) {
    for (const field of fields) console.log(terminal(`${recipe}: ${field} changed`));
  }
  for (const word of diff.refusals) console.log(terminal(word));
}

function printChange(result: Change, out = console.log): void {
  if (result.version !== undefined) out(`Compute policy version ${result.version} set.`);
  out(
    result.pointer
      ? terminal(`Release ${result.pointer.release} ${result.pointer.images.cuda.digest}`)
      : "No release pointer.",
  );
}

function printRefusalDetails(err: unknown): void {
  if (!(err instanceof ApiError)) return;
  const body = err.rawBody as Record<string, unknown> | undefined;
  if (!body) return;
  // The word is matched as the shared release type, so a word the table does not declare does not compile.
  const code = isPipelineReleaseRefusal(body.code) ? body.code : undefined;
  if (code === "invalid_manifest" && typeof body.field === "string")
    console.error(`Field: ${plain(body.field)}`);
  if (code === "release_clear_waiting_jobs" && typeof body.count === "number")
    console.error(`Waiting jobs of revoked images: ${body.count}.`);
  if (typeof body.waiting_revoked_jobs === "number" && body.waiting_revoked_jobs > 0)
    console.error(`Waiting jobs of this revoked image: ${body.waiting_revoked_jobs}.`);
  if (code === "canary_not_passed") {
    const canary = ComputeCanaryVerdictSchema.safeParse(body.canary);
    if (canary.success) printVerdict(canary.data, console.error);
  }
  if (
    code === "release_incompatible" ||
    code === "owner_changes_need_accept" ||
    code === "canary_not_passed"
  ) {
    if (Array.isArray(body.changes)) {
      for (const change of body.changes) {
        if (
          typeof change?.recipe === "string" &&
          typeof change.change === "string" &&
          typeof change.class === "string"
        )
          console.error(terminal(`${change.recipe}: ${change.change} (${change.class})`));
      }
    } else if (Array.isArray(body.refusals)) {
      for (const word of body.refusals) if (typeof word === "string") console.error(plain(word));
    }
  }
}

function printVerdict(
  canary: NonNullable<Awaited<ReturnType<typeof showComputeRelease>>["canary"]>,
  out = console.log,
): void {
  out(terminal(`Canary: ${canary.verdict}`));
  for (const { dataset_id, recipe, state, refusal_code } of canary.pairs)
    out(
      terminal(
        `${dataset_id} ${recipe} ${state ?? "no stamp"}${refusal_code ? ` (${refusal_code})` : ""}`,
      ),
    );
}

async function releaseAction<T extends object>(
  options: Options,
  request: () => Promise<T>,
  print: (answer: T) => void | Promise<void>,
  dryRunToStderr = false,
) {
  if (!requireSignedIn()) return;
  try {
    const result = await request();
    if (options.json) await writeJson(result, 2);
    else await print(result);
    if ("dry_run" in result && result.dry_run === true)
      say(options.json || dryRunToStderr)(DRY_RUN);
  } catch (err) {
    failWith(err, null, "Could not complete the release command.", undefined, { json: true });
    printRefusalDetails(err);
  }
}

export const releaseCommand = new Command("release").description(
  "Manage admitted pipeline releases",
);

function verb(name: string, description: string, help: string, writes = false): Command {
  const command = releaseCommand
    .command(name)
    .description(description)
    .option("--json", "Print the Worker's answer as JSON")
    .addHelpText(
      "after",
      `\n${help}\n\nExit codes\n  0  Done or dry run printed.\n  1  Refused or unreachable.`,
    );
  if (writes) command.option("--apply", "Write the change. The default is a dry run.");
  return command;
}

verb(
  "admit",
  "Record an image's own manifest",
  "Owner only for a version 0 print. Writes one immutable release object under the image digest.",
  true,
)
  .requiredOption("--image <ref>", "Digest-only image reference")
  .requiredOption("--print <file>", "File containing the image's manifest or version print")
  .option(
    "--release <label>",
    "Release label, required for version 0 and checked against version 1",
  )
  .option("--sif <digest>", "Signed SIF artifact digest, required for version 1")
  .action(async (options: AdmitOptions) => {
    if (!requireSignedIn()) return;
    let manifest: string;
    try {
      manifest = await Bun.file(options.print).text();
    } catch {
      failMessage("Could not read the manifest print file.", {
        json: true,
        answered: true,
      });
      return;
    }
    await releaseAction(
      options,
      () =>
        admitComputeRelease({
          image: options.image,
          manifest,
          release: options.release,
          sif_digest: options.sif,
          apply: options.apply,
        }),
      (result) => {
        printObject(result.object);
        if (result.created !== undefined)
          console.log(
            result.created ? "Release object created." : "Release object already present.",
          );
      },
    );
  });

verb("show", "Verify and show one release", "Admin or owner. Writes nothing.")
  .argument("<digest>", "Image digest")
  .action((digest: string, options: Options) =>
    releaseAction(
      options,
      () => showComputeRelease(digest),
      (result) => {
        console.log(`Verification: ${plain(result.verification)}`);
        if (result.object) printObject(result.object, result.verification === "verified");
        if (result.diff) printDiff(result.diff);
        if (result.canary) printVerdict(result.canary);
        if (result.waiting_revoked_jobs)
          console.log(
            `Waiting jobs of this revoked image: ${result.waiting_revoked_jobs}. Cancel them with nemar admin compute jobs cancel.`,
          );
      },
    ),
  );

verb("list", "List admitted releases and policy history", "Admin or owner. Writes nothing.").action(
  (options: Options) =>
    releaseAction(options, listComputeReleases, (result) => {
      const current = result.current;
      console.log(
        current
          ? terminal(`Current release ${current.release} ${current.images.cuda.digest}`)
          : "No current release.",
      );
      for (const entry of result.releases)
        console.log(
          terminal(
            `${entry.digest} ${entry.release} ${entry.flavor} ${entry.admitted_at}${entry.verdict ? ` ${entry.verdict}` : ""}`,
          ),
        );
      if (result.truncated) console.log("The release listing is truncated.");
      for (const row of result.history) {
        const pointer = row.pointer;
        console.log(
          terminal(
            `Policy version ${row.version} ${row.created_at} ${pointer === "unreadable" ? pointer : (pointer?.images.cuda.digest ?? "no release")}`,
          ),
        );
      }
    }),
);

verb("candidate", "Bind the candidate image for canary dispatch", "Owner only.", true)
  .argument("<digest>", "Candidate CUDA image digest")
  .option("--dataset <ids...>", "Canary dataset IDs")
  .option("--recipe <names...>", "Canary recipe names")
  .option("--input <kind>", "Canary input, zarr or bids")
  .option("--accept", "Accept a new recipe before binding the candidate")
  .action(
    (
      digest: string,
      options: Options & {
        dataset?: string[];
        recipe?: string[];
        input?: string;
        accept?: boolean;
      },
    ) => {
      const { dataset, recipe, input } = options;
      const config =
        dataset || recipe || input !== undefined
          ? PipelineCanarySettingsSchema.safeParse({ datasets: dataset, recipes: recipe, input })
          : undefined;
      if (config && !config.success) {
        return failMessage(
          "Use --dataset, --recipe and --input together with valid canary settings.",
          { answered: true, json: options.json },
        );
      }
      return releaseAction(
        options,
        () =>
          setComputeReleaseCandidate(digest, {
            apply: options.apply,
            canary: config?.data,
            accept: options.accept,
          }),
        (result) => {
          console.log(terminal(`Canary candidate ${result.candidate.digest}`));
          if (result.dry_run) {
            const added = result.changes
              ?.filter(({ change }) => change === "recipe_added")
              .map(({ recipe }) => recipe);
            if (added?.length)
              console.log(
                terminal(
                  `Recipes added: ${added.join(", ")}. --accept will be required with --apply.`,
                ),
              );
          }
          if (result.version !== undefined)
            console.log(`Compute policy version ${result.version} set.`);
        },
      );
    },
  );

verb(
  "revoke",
  "Withdraw an image digest",
  "Owner only. Removes the candidate binding if it names this image.",
  true,
)
  .argument("<digest>", "Image digest to revoke")
  .option("--note <text>", "Policy version note")
  .action((digest: string, options: Options) =>
    releaseAction(
      options,
      () => revokeComputeRelease(digest, { apply: options.apply, note: options.note }),
      (result) => {
        console.log(terminal(`Revoked image ${digest}`));
        printChange(result);
      },
    ),
  );

verb(
  "canary",
  "Dispatch the policy's canary datasets",
  "Admin or owner. Uses the candidate on registered runners.",
  true,
)
  .argument("<digest>", "Candidate CUDA image digest")
  .action((digest: string, options: Options) =>
    releaseAction(
      options,
      async () => {
        const result = await runComputeReleaseCanary(digest, options.apply);
        if (result.stopped || result.pairs.some((pair) => pair.result === "run_failed"))
          process.exitCode = 1;
        return result;
      },
      (result) => {
        console.log(terminal(`Image file: ${result.image_file}`));
        console.log(RUNNER_PLACEMENT);
        for (const pair of result.pairs)
          console.log(terminal(`${pair.dataset_id} ${pair.recipe} ${pair.result}`));
      },
    ),
  );

verb(
  "promote",
  "Set the current release",
  "Owner only. Writes one policy version naming the CUDA image and optional CPU image.",
  true,
)
  .argument("<cuda-digest>", "CUDA image digest")
  .option("--cpu <digest>", "CPU image digest to record")
  .option(
    "--accept",
    "Accept owner changes (including a new recipe) and an unpassed or unconfigured canary",
  )
  .option("--note <text>", "Policy version note")
  .option(
    "--recompute <scope>",
    "Which datasets this promotion makes eligible for the queue: none, new (default: datasets whose newest version never succeeded or reported nothing_to_process, ignoring runs under revoked images), or all (the usual rules for the promoted tuple). Requeueing those runs requires a change to the promoted recipe tuple (recipe version or engine). No scope requeues them after a same-tuple rebuild of a revoked image because the shared tuple filter still excludes them. Bump the recipe version or run the dataset by name. The dry run shows counts. --apply records the scope in the policy.",
    DEFAULT_PIPELINE_RECOMPUTE,
  )
  .action(
    (cuda: string, options: Options & { cpu?: string; accept?: boolean; recompute: string }) => {
      const scope = PipelineRecomputeSchema.safeParse(options.recompute);
      if (!scope.success) {
        return failMessage(INVALID_PIPELINE_RECOMPUTE, { answered: true, json: options.json });
      }
      return releaseAction(
        options,
        () =>
          promoteComputeRelease({
            cuda,
            cpu: options.cpu,
            accept: options.accept,
            recompute: scope.data,
            note: options.note,
            apply: options.apply,
          }),
        (result) => {
          printChange(result);
          printDiff(result.diff);
          if (result.canary) printVerdict(result.canary);
          if (result.dry_run) {
            if (result.recompute) {
              const { chosen, counts, upper_bound } = result.recompute;
              if (upper_bound && counts.length > 0) {
                console.log(
                  "Counts are an upper bound. Dispatch checks repository tags and available queue capacity.",
                );
              }
              for (const count of counts) {
                console.log(
                  terminal(
                    `${count.recipe} on ${count.input}: none 0, new ${count.new}, all ${count.all} (chosen: ${chosen})`,
                  ),
                );
              }
            }
            const added = new Set(
              result.diff.classification
                ?.filter(({ change }) => change === "recipe_added")
                .map(({ recipe }) => recipe),
            );
            for (const object of result.objects) printObject(object, true, added);
          }
        },
      );
    },
  );

for (const action of ["rollback", "clear"] as const) {
  const clear = action === "clear";
  verb(
    action,
    clear ? "Clear the release pointer" : "Restore the previous release pointer",
    clear
      ? "Owner only. Clears the release pointer, canary and revoked digests. Save the dry run's policy before a Worker rollback."
      : "Owner only. Writes a policy version restoring the most recent different pointer.",
    true,
  )
    .option("--note <text>", "Policy version note")
    .action((options: Options) =>
      releaseAction(
        options,
        () =>
          changeComputeRelease(action, {
            note: options.note,
            apply: options.apply,
          }),
        (result) => {
          if (clear && result.policy) {
            printChange(result, console.error);
            return writeJson(result.policy, 2);
          }
          printChange(result);
          if (!clear && result.dry_run && result.pointer) {
            console.log(
              terminal(
                `Recompute scope: ${result.pointer.recompute ?? DEFAULT_PIPELINE_RECOMPUTE}`,
              ),
            );
          }
        },
        clear,
      ),
    );
}
