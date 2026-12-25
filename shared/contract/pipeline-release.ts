import { z } from "zod";
import {
  type ComputeRecipe,
  type DeclarableCheckpoint,
  RECIPE_INPUTS,
  RECIPE_TRAITS,
  type RecipeTraits,
  STANDARD_CHECKPOINTS,
  recipeLabel,
} from "../compute-recipes.js";
import { LAUNCHER_EXIT_FIRST, LAUNCHER_EXIT_OK, LAUNCHER_FAILURE_CODES } from "../compute-state.js";
import { LAUNCH_SPEC_VERSION } from "./compute-launch.js";
import { PROGRESS_FORMAT } from "./compute-progress.js";
import {
  COMPUTE_IMAGE_DIGEST_RE,
  COMPUTE_IMAGE_REF_RE,
  COMPUTE_RECIPE_NAME_RE,
  PIPELINE_RELEASE_HASH_RE,
  PIPELINE_RELEASE_LABEL_RE,
} from "./compute.js";
import { isoDateTime } from "./iso-datetime.js";

export const PIPELINE_RELEASE_FORMAT = "nemar.pipeline-release.v1";
export const MANIFEST_V0 = "nemar.recipe-version.v0";
export const MANIFEST_V1 = "nemar.pipeline-manifest.v1";
export const PIPELINE_MANIFEST_PROVIDER_RE = /^[a-z0-9]{1,32}$/;
export const PIPELINE_MANIFEST_PREDICATE_TYPE =
  "https://nemar.org/attestations/pipeline-manifest/v1";
export const FIRST_PARTY_SIGNING_IDENTITY = String.raw`^https://github\.com/nemarOrg/nemar-process/\.github/workflows/image-nemar-python\.yml@refs/(tags/image-nemar-python-v[0-9]+\.[0-9]+\.[0-9]+|heads/main)$`;
export const FIRST_PARTY_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const FIRST_PARTY_IMAGE_REPOSITORY = "ghcr.io/nemarorg/nemar-python";
export const FIRST_PARTY_SIF_REPOSITORY = "oras://ghcr.io/nemarorg/nemar-python-sif";
export const PIPELINE_RELEASE_PREFIX = "pipeline-releases/";

export const releaseObjectKey = (digest: string): string =>
  `${PIPELINE_RELEASE_PREFIX}${digest.slice("sha256:".length)}.json`;

export const manifestText = (raw: string): string => (raw.endsWith("\n") ? raw.slice(0, -1) : raw);

export async function manifestSha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const flavor = z.enum(["cpu", "cuda"]);
const versionLabel = z.string().regex(PIPELINE_RELEASE_LABEL_RE);
const checkpoints = z
  .array(
    z
      .object({
        checkpoint: z.custom<DeclarableCheckpoint>((value) =>
          STANDARD_CHECKPOINTS.some((name) => name !== "stored" && name === value),
        ),
        steps: z.array(z.string().min(1).max(64)).min(1),
      })
      .strict(),
  )
  .nonempty();
const inputs = z.array(z.enum(RECIPE_INPUTS)).nonempty();

const matching = (pattern: RegExp) => z.string().regex(pattern);
const boundedInt = (min: number, max: number) => z.number().int().min(min).max(max);
const strict = <Shape extends z.ZodRawShape>(shape: Shape) => z.object(shape).strict();
const optionalList = <Item extends z.ZodTypeAny>(item: Item, max: number) =>
  z.array(item).max(max).optional();

const step = matching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const manifestLine = matching(/^[^\r\n]+$/);
const sha256 = matching(PIPELINE_RELEASE_HASH_RE);
const digest = matching(COMPUTE_IMAGE_DIGEST_RE);
const plugin = strict({ name: step, version: versionLabel });
const memory = strict({
  rule: z.literal("nemar.width-memory.v1"),
  base_mib: boundedInt(1, 1_048_576),
  bytes_per_channel_sample: boundedInt(1, 65_536),
  margin: z.number().min(1).max(16),
  max_width: boundedInt(1, 1024),
  cpu_percent: boundedInt(1, 100),
});
const title = z.string().refine((text) => {
  const length = Array.from(text).length;
  return length >= 1 && length <= 80;
});
const pipelineV1 = strict({
  id: matching(/^[a-z0-9]{1,32}-[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
  version: versionLabel,
  engine: matching(/^[a-z0-9_.-]+@[0-9A-Za-z._+-]+$/).max(64),
  inputs: inputs.max(4).refine((list) => new Set(list).size === list.length),
  checkpoints: z
    .array(checkpoints.element.extend({ steps: z.array(step).min(1).max(64) }))
    .min(1)
    .max(5),
  terminal_exits: z
    .record(
      matching(/^(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/),
      matching(/^[a-z][a-z0-9_]{0,63}$/),
    )
    .refine((entries) => Object.keys(entries).length <= 16),
  pre_checks: z.array(step).optional(),
  plugins: optionalList(plugin, 16),
  outputs: strict({
    signals: z.boolean().optional(),
    files_per_recording: boundedInt(1, 1000).optional(),
    private_suffixes: optionalList(matching(/^_[a-z0-9]+\.[a-z]{2,5}$/), 16),
    runner_facts: z.enum(["separated", "inline"]).optional(),
  }).optional(),
  resources: strict({ memory: memory.optional() }).optional(),
  presentation: strict({
    title: title.optional(),
    order: boundedInt(0, 1000).optional(),
    show: optionalList(matching(/^[a-z_]{1,32}$/), 16),
  }).optional(),
});

const manifestV1 = strict({
  format: z.literal(MANIFEST_V1),
  provider: matching(PIPELINE_MANIFEST_PROVIDER_RE),
  release: versionLabel,
  source: strict({
    repository: matching(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
    commit: matching(/^[0-9a-f]{40}$/),
  }),
  contract: strict({ launch_spec: z.number().int(), progress: z.number().int() }),
  flavor,
  pipelines: z.array(pipelineV1).min(1).max(32),
});

type PipelineV1 = z.infer<typeof pipelineV1>;
type ReleaseRecipe = Pick<ComputeRecipe, "engine" | "version" | "inputs" | "checkpoints"> &
  Partial<
    Pick<
      PipelineV1,
      "terminal_exits" | "pre_checks" | "plugins" | "outputs" | "resources" | "presentation"
    >
  > & { terminalExits?: number[] };
interface ManifestV0 {
  format: typeof MANIFEST_V0;
  flavor: z.infer<typeof flavor>;
  recipes: Record<string, ReleaseRecipe>;
}
type ManifestV1 = Omit<z.infer<typeof manifestV1>, "pipelines"> & {
  recipes: Record<string, ReleaseRecipe>;
};
export type ReleaseManifest = ManifestV0 | ManifestV1;
type ManifestFormat = ReleaseManifest["format"];

function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readManifestJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function detectManifestFormat(text: string): ManifestFormat {
  return jsonObject(readManifestJson(text))?.format === MANIFEST_V1 ? MANIFEST_V1 : MANIFEST_V0;
}

function namesMatch(record: Record<string, unknown>, names: readonly string[]): boolean {
  return (
    Object.keys(record).length === names.length &&
    names.every((name) => Object.hasOwn(record, name))
  );
}

/** The first-party namespace and the product labels it reserves for admitted recipes. */
export function recipeNameProblem(
  name: string,
  others: readonly string[],
  registry: readonly Pick<RecipeTraits, "name">[] = RECIPE_TRAITS,
): boolean {
  if (!COMPUTE_RECIPE_NAME_RE.test(name) || !name.startsWith("nemar-") || name === "nemar-")
    return true;
  const label = recipeLabel({ name });
  return (
    registry.some((entry) => entry.name !== name && recipeLabel(entry) === label) ||
    others.some((other) => other !== name && recipeLabel({ name: other }) === label)
  );
}

/** Read the image's own print without changing the bytes that were hashed. */
export function parseManifestV0(
  text: string,
): { ok: true; manifest: ManifestV0 } | { ok: false; field: string } {
  const invalid = (field: string) => ({ ok: false as const, field });
  const raw = jsonObject(readManifestJson(text));
  if (!raw) return invalid("manifest");
  const kind = flavor.safeParse(raw.flavor);
  if (!kind.success) return invalid("flavor");
  if (typeof raw.eegprep !== "string" || `eegprep@${raw.eegprep}`.length > 64)
    return invalid("eegprep");
  if (/[^ -~]/.test(raw.eegprep)) return invalid("eegprep");
  const versions = jsonObject(raw.recipes);
  const names = Object.keys(versions ?? {});
  if (!versions || !names.length || names.some((name) => recipeNameProblem(name, names)))
    return invalid("recipes");
  const offered = jsonObject(raw.inputs);
  if (!offered || !namesMatch(offered, names)) return invalid("inputs");
  const declared = jsonObject(raw.checkpoints);
  if (!declared || !namesMatch(declared, names)) return invalid("checkpoints");

  const recipes: Record<string, ReleaseRecipe> = Object.create(null);
  for (const name of names) {
    const version = versionLabel.safeParse(versions[name]);
    if (!version.success) return invalid("recipes");
    const kinds = inputs.safeParse(offered[name]);
    if (!kinds.success || new Set(kinds.data).size !== kinds.data.length) return invalid("inputs");
    const list = checkpoints.safeParse(declared[name]);
    if (!list.success) return invalid("checkpoints");
    let previous = -1;
    const seen = new Set<string>();
    for (const entry of list.data) {
      const order = STANDARD_CHECKPOINTS.indexOf(entry.checkpoint);
      if (order <= previous) return invalid("checkpoints");
      previous = order;
      for (const step of entry.steps) {
        if (seen.has(step)) return invalid("checkpoints");
        seen.add(step);
      }
    }
    recipes[name] = {
      version: version.data,
      engine: `eegprep@${raw.eegprep}`,
      inputs: kinds.data,
      checkpoints: list.data,
    };
  }
  return { ok: true, manifest: { format: MANIFEST_V0, flavor: kind.data, recipes } };
}

const invalidV1 = (reason: string) => ({ ok: false as const, reason });
const launcherExits = new Set(LAUNCHER_FAILURE_CODES.map((_, i) => LAUNCHER_EXIT_FIRST + i));

function readManifestV1(text: string, firstParty: boolean) {
  const raw = jsonObject(readManifestJson(text));
  if (!raw || !manifestLine.safeParse(text).success) return invalidV1("manifest");
  const parsed = manifestV1.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.code === "unrecognized_keys") return invalidV1("unexpected_key");
    const path = issue?.path;
    if (firstParty && raw.provider === "nemar" && path?.[0] === "pipelines" && path.at(-1) === "id")
      return invalidV1("recipes");
    if (path?.includes("terminal_exits")) {
      if (path.at(-1) === String(LAUNCHER_EXIT_OK)) return invalidV1("exit_zero");
      return invalidV1("terminal_exits");
    }
    return invalidV1(path?.filter((key) => typeof key === "string").at(-1) ?? "manifest");
  }
  const { pipelines, ...header } = parsed.data;
  if (firstParty && header.provider !== "nemar") return invalidV1("provider_not_first_party");
  const names = pipelines.map(({ id }) => id);
  if (firstParty && names.some((name) => recipeNameProblem(name, names)))
    return invalidV1("recipes");
  const recipes: Record<string, ReleaseRecipe> = Object.create(null);
  for (const { id, terminal_exits, ...recipe } of pipelines) {
    if (id.split("-")[0] !== header.provider) return invalidV1("pipeline_provider_differs");
    if (Object.hasOwn(recipes, id)) return invalidV1("duplicate_pipeline");
    let previous = -1;
    const seen = new Set<string>();
    for (const entry of recipe.checkpoints) {
      const order = STANDARD_CHECKPOINTS.indexOf(entry.checkpoint);
      if (order <= previous) return invalidV1("checkpoint_order");
      previous = order;
      if (entry.steps.some((step) => seen.has(step))) return invalidV1("step_in_two_checkpoints");
      for (const step of entry.steps) seen.add(step);
    }
    const terminalExits = [...new Set(Object.keys(terminal_exits).map(Number))].sort(
      (a, b) => a - b,
    );
    if (terminalExits.some((exit) => launcherExits.has(exit))) return invalidV1("launcher_exit");
    recipes[id] = { ...recipe, terminal_exits, terminalExits };
  }
  return { ok: true as const, manifest: { ...header, recipes } satisfies ManifestV1 };
}

/** The portable v1 contract used by manifest producers of any provider. */
export function parsePortableManifestV1(text: string) {
  return readManifestV1(text, false);
}

/** The v1 contract plus the Worker's first-party recipe rules. */
export function parseManifestV1(text: string) {
  return readManifestV1(text, true);
}

export function parseManifest(format: string, text: string) {
  if (format === MANIFEST_V0) return parseManifestV0(text);
  if (format === MANIFEST_V1) return parseManifestV1(text);
  return invalidV1("format");
}

export const PipelineManifestPredicateSchema = strict({
  manifest_text: manifestLine,
  manifest_sha256: sha256,
  sif_digest: digest,
});

export async function parseManifestPredicate(raw: unknown) {
  const parsed = PipelineManifestPredicateSchema.safeParse(raw);
  if (!parsed.success) return invalidV1("invalid_predicate");
  if ((await manifestSha256(parsed.data.manifest_text)) !== parsed.data.manifest_sha256)
    return invalidV1("predicate_hash_differs");
  return { ok: true as const, predicate: parsed.data };
}

const fields = ["version", "engine", "inputs", "checkpoints"] as const;
type Refusal = "unknown_recipe" | "missing_recipe" | "input_not_offered";

/** Compare the facts the Worker consumes. Input compatibility is always against the compiled registry. */
export function releaseDiff(
  current: ReleaseManifest,
  candidate: ReleaseManifest,
  registry: readonly Pick<RecipeTraits, "name" | "inputs">[] = RECIPE_TRAITS,
) {
  const changes: { recipe: string; fields: (typeof fields)[number][] }[] = [];
  const refusals = new Set<Refusal>();
  const before = current.recipes;
  for (const [recipe, entry] of Object.entries(candidate.recipes)) {
    const compiled = registry.find((entry) => entry.name === recipe);
    if (!compiled) refusals.add("unknown_recipe");
    else if (entry.inputs.some((kind) => !compiled.inputs.includes(kind))) {
      refusals.add("input_not_offered");
    }
    const prior = Object.hasOwn(before, recipe) ? before[recipe] : undefined;
    const changed = fields.filter(
      (field) => JSON.stringify(prior?.[field]) !== JSON.stringify(entry[field]),
    );
    if (changed.length) changes.push({ recipe, fields: changed });
  }
  for (const { name } of registry) {
    if (!Object.hasOwn(candidate.recipes, name)) refusals.add("missing_recipe");
  }
  return { changes, refusals: [...refusals] };
}

export type ReleaseDiffEntry = {
  recipe: string;
  change: string;
  class: "provider" | "owner" | "release";
};
const providerFields = [
  "version",
  "engine",
  "terminal_exits",
  "plugins",
  "pre_checks",
  "outputs",
  "resources",
  "presentation",
] as const;

/** Classify an image manifest against the current release and the Worker's compiled capabilities. */
export function classifyReleaseDiff(
  current: ReleaseManifest,
  candidate: ReleaseManifest,
  {
    registry,
    firstParty,
  }: { registry: readonly Pick<RecipeTraits, "name" | "inputs">[]; firstParty: boolean },
): ReleaseDiffEntry[] {
  const changes: ReleaseDiffEntry[] = [];
  if (candidate.format === MANIFEST_V1) {
    const { launch_spec, progress } = candidate.contract;
    if (launch_spec !== Number(LAUNCH_SPEC_VERSION.split(".v")[1]))
      changes.push({ recipe: "contract", change: "launch_spec", class: "release" });
    if (progress !== Number(PROGRESS_FORMAT.split(".v")[1]))
      changes.push({ recipe: "contract", change: "progress", class: "release" });
  }
  const before = current.recipes;
  const after = candidate.recipes;
  const names = Object.keys(after);
  for (const recipe of [...new Set([...Object.keys(before), ...names])].sort()) {
    const add = (change: string, kind: ReleaseDiffEntry["class"]) =>
      changes.push({ recipe, change, class: kind });
    const prior = Object.hasOwn(before, recipe) ? before[recipe] : undefined;
    const next = Object.hasOwn(after, recipe) ? after[recipe] : undefined;
    if (!next) {
      add("pipeline_removed", "owner");
      continue;
    }
    const compiled = registry.find((entry) => entry.name === recipe);
    if (firstParty ? recipeNameProblem(recipe, names, registry) : !compiled) {
      add("unknown_recipe", "release");
      continue;
    }
    if (!prior) add(compiled ? "pipeline_added" : "recipe_added", "owner");
    const offered = compiled?.inputs ?? RECIPE_INPUTS;
    for (const input of RECIPE_INPUTS) {
      if (next.inputs.includes(input)) {
        if (!offered.includes(input)) add(`input_not_offered:${input}`, "release");
        else if (prior && !prior.inputs.includes(input)) add(`input_added:${input}`, "owner");
      } else if (prior?.inputs.includes(input)) add(`input_removed:${input}`, "owner");
    }
    if (!prior) continue;
    for (const field of providerFields) {
      if (candidate.format === MANIFEST_V0 && field !== "version" && field !== "engine") continue;
      if (JSON.stringify(prior[field]) !== JSON.stringify(next[field])) add(field, "provider");
    }
    for (const name of STANDARD_CHECKPOINTS) {
      const previous = prior.checkpoints.find((entry) => entry.checkpoint === name);
      const checkpoint = next.checkpoints.find((entry) => entry.checkpoint === name);
      if (!previous && checkpoint) add(`checkpoint_added:${name}`, "owner");
      if (previous && !checkpoint) add(`checkpoint_removed:${name}`, "owner");
      if (
        previous &&
        checkpoint &&
        JSON.stringify(previous.steps) !== JSON.stringify(checkpoint.steps)
      )
        add(`steps:${name}`, "provider");
    }
  }
  return changes;
}

// Keep the original display fields for CLIs that predate the classification.
export function releaseDiffView(current: ReleaseManifest, candidate: ReleaseManifest) {
  const classification = classifyReleaseDiff(current, candidate, {
    registry: RECIPE_TRAITS,
    firstParty: true,
  });
  const { changes, refusals } = releaseDiff(current, candidate);
  return {
    changes,
    refusals: refusals.filter(
      (word) => word !== "unknown_recipe" || classification.some(({ change }) => change === word),
    ),
    classification,
  };
}

const personAdmission = z
  .object({
    at: isoDateTime(),
    by: z.literal("person"),
    user_id: z.number().int().positive(),
  })
  .strict();
const workflowAdmission = personAdmission.extend({
  by: z.literal("workflow"),
  run_id: z.number().int().positive(),
});
const releaseObject = z
  .object({
    format: z.literal(PIPELINE_RELEASE_FORMAT),
    provider: z.literal("nemar"),
    release: versionLabel,
    flavor,
    image: z
      .object({
        ref: z.string().regex(COMPUTE_IMAGE_REF_RE),
        digest,
      })
      .strict(),
    manifest_text: z.string(),
    manifest_sha256: sha256,
  })
  .strict();
export const PipelineReleaseObjectSchema = z.discriminatedUnion("manifest_format", [
  releaseObject.extend({ manifest_format: z.literal(MANIFEST_V0), admitted: personAdmission }),
  releaseObject.extend({
    manifest_format: z.literal(MANIFEST_V1),
    sif_digest: digest,
    admitted: z.discriminatedUnion("by", [personAdmission, workflowAdmission]),
  }),
]);
export type PipelineReleaseObject = z.infer<typeof PipelineReleaseObjectSchema>;
