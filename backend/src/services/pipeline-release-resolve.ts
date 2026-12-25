import { z } from "zod";
import {
  type ComputeRecipe,
  type DeclarableCheckpoint,
  RECIPE_TRAITS,
  type RecipeCheckpoint,
  type RecipeRelease,
  checkpointMapAt,
  findRecipe,
  recipeTraits,
} from "../../../shared/compute-recipes.js";
import {
  COMPUTE_IMAGE_DIGEST_RE,
  type ComputePolicy,
  DEFAULT_PIPELINE_RECOMPUTE,
  PIPELINE_RELEASE_HASH_RE,
  type PipelineRecompute,
} from "../../../shared/contract/compute.js";
import {
  MANIFEST_V0,
  MANIFEST_V1,
  type PipelineReleaseObject,
  type ReleaseManifest,
} from "../../../shared/contract/pipeline-release.js";
import type { Bindings } from "../types/bindings.js";
import { getPolicy } from "./compute-policy.js";
import { type RuntimeImage, imageFacts, readRuntimeImage } from "./compute-runtime-image.js";
import { pointerOf, readReleaseObject } from "./pipeline-release.js";

type ReleaseEnv = Pick<Bindings, "DB" | "COMPUTE_RECORDS">;
type ReleaseFacts = { object: PipelineReleaseObject; manifest: ReleaseManifest };
type ReadFailure = "release_absent" | "release_unreadable" | "release_tampered";
type RefusedRead = { kind: "refused"; word: ReadFailure; retryable: boolean };
type ReleaseRead = ({ kind: "verified" } & ReleaseFacts) | RefusedRead;

const fallbackBrand: unique symbol = Symbol("pipeline release fallback");
const verifiedReleaseBrand: unique symbol = Symbol("verified policy-bound pipeline release");
export type VerifiedRelease = ReleaseFacts & { readonly [verifiedReleaseBrand]: true };

type FallbackRelease = { kind: "fallback"; readonly [fallbackBrand]: true };
type SelectedRelease = { kind: "release" } & ReleaseFacts;
export type CurrentRelease =
  | FallbackRelease
  | (SelectedRelease & { recompute: PipelineRecompute })
  | { kind: "refused"; word: "release_unavailable" };

type CandidateRefusal =
  | "release_not_candidate"
  | "release_revoked"
  | "release_tuple_shared"
  | "release_unknown"
  | "release_flavor";
type CandidateRelease =
  | SelectedRelease
  | { kind: "refused"; word: CandidateRefusal | "release_unavailable" };
type DispatchRelease = CurrentRelease | CandidateRelease;

function refused(
  digest: string,
  word: ReadFailure,
  errorClass?: string,
  retryable = false,
): RefusedRead {
  console.error(
    `[pipeline-release] ${word} digest=${digest}${errorClass ? ` class=${errorClass}` : ""}`,
  );
  return { kind: "refused", word, retryable };
}

async function verifiedObject(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  digest: string,
  acceptsHash: (hash: string) => boolean,
): Promise<ReleaseRead> {
  let read: Awaited<ReturnType<typeof readReleaseObject>>;
  try {
    read = await readReleaseObject(env, digest, true);
  } catch (err) {
    return refused(
      digest,
      "release_unreadable",
      err instanceof Error ? err.name : typeof err,
      true,
    );
  }
  if (!read) return refused(digest, "release_absent");
  if (!read.ok && read.word === "release_unreadable") {
    return refused(digest, read.word, "InvalidReleaseObject");
  }
  if (!read.ok) return refused(digest, read.word);
  if (!acceptsHash(read.object.manifest_sha256)) return refused(digest, "release_tampered");
  return { kind: "verified", object: read.object, manifest: read.manifest };
}

async function resolveCurrentRelease(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  policy: ComputePolicy,
): Promise<CurrentRelease> {
  const pointer = pointerOf(policy);
  if (!pointer) return { kind: "fallback", [fallbackBrand]: true };
  const { digest, manifest_sha256 } = pointer.images.cuda;
  const read = await verifiedObject(env, digest, (hash) => hash === manifest_sha256);
  if (read.kind === "refused") return { kind: "refused", word: "release_unavailable" };
  return { ...read, kind: "release", recompute: pointer.recompute ?? DEFAULT_PIPELINE_RECOMPUTE };
}

export async function currentRelease(env: ReleaseEnv): Promise<CurrentRelease> {
  return (await currentReleaseWithPolicy(env)).release;
}

/** Read the release and dispatch limits from the same stored policy version. */
export async function currentReleaseWithPolicy(
  env: ReleaseEnv,
): Promise<{ release: CurrentRelease; policy: ComputePolicy }> {
  const { policy } = await getPolicy(env.DB);
  return { release: await resolveCurrentRelease(env, policy), policy };
}

export async function candidateRelease(
  env: ReleaseEnv,
  policy: ComputePolicy,
  digest: string,
): Promise<CandidateRelease> {
  const candidate = policy.pipelines.canary?.candidate;
  if (policy.pipelines.revoked?.includes(digest))
    return { kind: "refused", word: "release_revoked" };
  if (candidate?.digest !== digest) return { kind: "refused", word: "release_not_candidate" };
  const read = await verifiedObject(env, digest, (hash) => hash === candidate.manifest_sha256);
  if (read.kind === "refused")
    return {
      kind: "refused",
      word: read.word === "release_absent" ? "release_unknown" : "release_unavailable",
    };
  if (read.object.flavor !== "cuda") return { kind: "refused", word: "release_flavor" };
  const conflict = await candidateTupleConflict(env, policy, read.manifest);
  if (conflict) return { kind: "refused", word: conflict };
  return { ...read, kind: "release" };
}

/** Stamps and derivative keys use the recipe tuple, so the candidate needs its own tuple. */
export async function candidateTupleConflict(
  env: Pick<ReleaseEnv, "COMPUTE_RECORDS">,
  policy: ComputePolicy,
  manifest: ReleaseManifest,
) {
  const canary = policy.pipelines.canary;
  if (!canary) return null;
  const current = await resolveCurrentRelease(env, policy);
  if (current.kind === "refused") return current.word;
  const baselines =
    current.kind === "release" ? [fallbackManifest(), current.manifest] : [fallbackManifest()];
  const { recipes, input } = canary;
  for (const recipe of recipes) {
    const offered = manifest.recipes[recipe];
    if (!Object.hasOwn(manifest.recipes, recipe) || !offered?.inputs.includes(input)) continue;
    if (
      baselines.some(({ recipes: baseline }) => {
        const entry = baseline[recipe];
        return (
          entry?.version === offered.version &&
          entry.engine === offered.engine &&
          entry.inputs.includes(input)
        );
      })
    )
      return "release_tuple_shared" as const;
  }
  return null;
}

export function dispatchReleaseWithPolicy(
  env: ReleaseEnv & Pick<Bindings, "COMPUTE_RUNTIME_IMAGE">,
  digest?: undefined,
  snapshot?: CurrentRelease,
): Promise<{
  release: CurrentRelease | { kind: "refused"; word: "release_revoked" };
  policy: ComputePolicy;
}>;
export function dispatchReleaseWithPolicy(
  env: ReleaseEnv & Pick<Bindings, "COMPUTE_RUNTIME_IMAGE">,
  digest: string | undefined,
  snapshot?: CurrentRelease,
): Promise<{ release: DispatchRelease; policy: ComputePolicy }>;
export async function dispatchReleaseWithPolicy(
  env: ReleaseEnv & Pick<Bindings, "COMPUTE_RUNTIME_IMAGE">,
  digest?: string,
  snapshot?: CurrentRelease,
): Promise<{ release: DispatchRelease; policy: ComputePolicy }> {
  const { policy } = await getPolicy(env.DB);
  if (digest !== undefined) return { policy, release: await candidateRelease(env, policy, digest) };
  const selected =
    snapshot === undefined
      ? policy.pipelines.release?.images.cuda.digest
      : snapshot.kind === "release"
        ? snapshot.object.image.digest
        : undefined;
  if (selected && policy.pipelines.revoked?.includes(selected))
    return { policy, release: { kind: "refused", word: "release_revoked" } };
  const release = snapshot ?? (await resolveCurrentRelease(env, policy));
  if (release.kind === "fallback") {
    const image = dispatchImage(env, release);
    if (image.state === "ok" && policy.pipelines.revoked?.includes(image.digest))
      return { policy, release: { kind: "refused", word: "release_revoked" } };
  }
  return { policy, release };
}

const FLOOR_PREPROCESS_STEPS = Object.freeze([
  "flatline",
  "drift",
  "line_noise_measure",
  "line_noise",
  "qc_amplitude",
  "bad_channels",
  "bad_windows",
] as const);

const checkpoint = (name: DeclarableCheckpoint, steps: readonly string[]): RecipeCheckpoint =>
  Object.freeze({ checkpoint: name, steps: Object.freeze([...steps]) });

/** The frozen engine, kept for pointerless dispatch and historical runs under the pipeline release ADR. */
const RECIPE_ENGINE = "eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51";

/** nemar-floor's checkpoint map from 1.0.0-b3 to 1.0.0-b5, kept for those retired versions. */
const FLOOR_CHECKPOINTS_TO_B5: readonly RecipeCheckpoint[] = Object.freeze([
  checkpoint("import", ["load", "signal_channels"]),
  checkpoint("preprocess", FLOOR_PREPROCESS_STEPS),
  checkpoint("quality", ["qc"]),
]);

/**
 * nemar-floor's checkpoint map from 1.0.0-b6 on: the earlier map, with the Zarr input's own steps
 * (`signal`, “A derivative signal is one packed biosig-zarr file per recording, and the floor’s cleaned EEG is the only one for now”) counted at `quality` after `qc`.
 */
const FLOOR_CHECKPOINTS: readonly RecipeCheckpoint[] = Object.freeze([
  checkpoint("import", ["load", "signal_channels"]),
  checkpoint("preprocess", FLOOR_PREPROCESS_STEPS),
  checkpoint("quality", ["qc", "signal"]),
]);

/** nemar-ica's checkpoint map, declared once for its current version and the retired ones that share it. */
const ICA_CHECKPOINTS: readonly RecipeCheckpoint[] = Object.freeze([
  checkpoint("import", ["load", "signal_channels"]),
  checkpoint("preprocess", [
    "floor_decisions",
    ...FLOOR_PREPROCESS_STEPS,
    "qc",
    "ica_eligibility",
    "iclabel_locations",
    "asr",
    "reref",
  ]),
  checkpoint("ica", ["ica"]),
  checkpoint("iclabel", ["iclabel"]),
  checkpoint("quality", ["nemar-quality", "nemar-spectrum"]),
]);

/**
 * FROZEN. These are the values the registry held when releases were introduced
 * (“A pipeline release is a manifest stored under its image digest, and the owner policy names the current one”).
 * They are never edited: a new image is admitted and promoted with `nemar admin compute release`.
 * They are read only while no release is promoted, and for runs made before any release.
 */
const FROZEN_RECIPE_RELEASES = Object.freeze({
  "nemar-floor": Object.freeze({
    version: "1.0.0-b7",
    engine: RECIPE_ENGINE,
    checkpoints: FLOOR_CHECKPOINTS,
    // 1.0.0-b3 to 1.0.0-b5 declared the map without `signal`, kept under `retired` (the mechanism of nemar-cli
    // #2864): a b3, b4 or b5 run stamped or keyed after the move reads it.
    retired: Object.freeze([
      { version: "1.0.0-b3", checkpoints: FLOOR_CHECKPOINTS_TO_B5 },
      { version: "1.0.0-b4", checkpoints: FLOOR_CHECKPOINTS_TO_B5 },
      { version: "1.0.0-b5", checkpoints: FLOOR_CHECKPOINTS_TO_B5 },
      { version: "1.0.0-b6", checkpoints: FLOOR_CHECKPOINTS },
    ]),
  }),
  "nemar-ica": Object.freeze({
    version: "1.0.0-b7",
    engine: RECIPE_ENGINE,
    checkpoints: ICA_CHECKPOINTS,
    // Versions 1.0.0-b3 through 1.0.0-b6 declared the same map, kept under `retired` for runs stamped or keyed
    // after the move (nemar-cli #2864).
    retired: Object.freeze([
      { version: "1.0.0-b3", checkpoints: ICA_CHECKPOINTS },
      { version: "1.0.0-b4", checkpoints: ICA_CHECKPOINTS },
      { version: "1.0.0-b5", checkpoints: ICA_CHECKPOINTS },
      { version: "1.0.0-b6", checkpoints: ICA_CHECKPOINTS },
    ]),
  }),
} satisfies Record<string, RecipeRelease>);

function hasFrozenRecipe(name: unknown): name is keyof typeof FROZEN_RECIPE_RELEASES {
  return typeof name === "string" && Object.hasOwn(FROZEN_RECIPE_RELEASES, name);
}

function fallbackRecipe(name: unknown): ComputeRecipe | null {
  if (!hasFrozenRecipe(name)) return null;
  const traits = findRecipe(name);
  return traits === null ? null : Object.freeze({ ...traits, ...FROZEN_RECIPE_RELEASES[name] });
}

/** The manifest-shaped comparison baseline before the first promotion. */
export function fallbackManifest(): ReleaseManifest {
  const recipes = Object.fromEntries(
    RECIPE_TRAITS.map(({ name }) => {
      const recipe = fallbackRecipe(name);
      if (!recipe) throw new Error(`No frozen release for ${name}`);
      const { version, engine, inputs, checkpoints } = recipe;
      return [name, { version, engine, inputs, checkpoints }];
    }),
  );
  return { format: MANIFEST_V0, flavor: "cpu", recipes };
}

function recipeCheckpointMap(name: string, version: string): readonly RecipeCheckpoint[] | null {
  return hasFrozenRecipe(name) ? checkpointMapAt(FROZEN_RECIPE_RELEASES[name], version) : null;
}

/** The pre-0160 derivative backfill needs only the frozen version and its map. */
export function legacyCheckpointMaps() {
  return Object.entries(FROZEN_RECIPE_RELEASES).map(([name, { version, checkpoints }]) => ({
    name,
    version,
    checkpoints,
  }));
}

function frozenCheckpoints(map: readonly RecipeCheckpoint[]): readonly RecipeCheckpoint[] {
  return Object.freeze(
    map.map(({ checkpoint, steps }) =>
      Object.freeze({ checkpoint, steps: Object.freeze([...steps]) }),
    ),
  );
}

export function effectiveRecipe(
  name: string,
  current: FallbackRelease | SelectedRelease,
): ComputeRecipe | null {
  if (current.kind === "fallback") return fallbackRecipe(name);
  return manifestRecipe(name, current.manifest.recipes[name]);
}

function manifestRecipe(name: string, entry: ReleaseManifest["recipes"][string] | undefined) {
  if (!entry) return null;
  const traits = recipeTraits(name);
  if (!traits) return null;
  return {
    ...traits,
    version: entry.version,
    engine: entry.engine,
    checkpoints: frozenCheckpoints(entry.checkpoints),
    inputs: traits.inputs.filter((input) => entry.inputs.includes(input)),
  };
}

export function dispatchImage(
  env: Pick<Bindings, "COMPUTE_RUNTIME_IMAGE">,
  current: FallbackRelease | SelectedRelease,
): RuntimeImage {
  if (current.kind === "fallback") return readRuntimeImage(env);
  const facts = imageFacts(current.object.image.ref);
  return facts ? { state: "ok", ...facts } : { state: "invalid" };
}

interface ReleaseBindings {
  version: number;
  pairs: Map<string, Set<string>>;
}

// Policy is append-only. Keep separate histories for separate D1 bindings in the same isolate.
const histories = new WeakMap<D1Database, { version: number; read: Promise<ReleaseBindings> }>();

// Historical policy can contain unrelated settings this Worker no longer understands.
const BindingImageSchema = z.object({
  digest: z.string().regex(COMPUTE_IMAGE_DIGEST_RE),
  manifest_sha256: z.string().regex(PIPELINE_RELEASE_HASH_RE),
});
const PolicyBindingsSchema = z.object({
  pipelines: z
    .object({
      release: z
        .object({
          images: z.object({ cuda: BindingImageSchema, cpu: BindingImageSchema.optional() }),
        })
        .optional(),
      canary: z.object({ candidate: BindingImageSchema.optional() }).optional(),
    })
    .optional(),
});

async function readBindings(db: D1Database): Promise<ReleaseBindings> {
  const { results } = await db
    .prepare("SELECT version, policy_json FROM compute_policy ORDER BY version")
    .all<{ version: number; policy_json: string }>();
  const pairs = new Map<string, Set<string>>();
  for (const row of results) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.policy_json);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
    const parsed = PolicyBindingsSchema.safeParse(raw);
    if (!parsed.success) {
      console.error(`[pipeline-release] policy_version_unreadable version=${row.version}`);
      continue;
    }
    const { release, canary } = parsed.data.pipelines ?? {};
    for (const image of [release?.images.cuda, release?.images.cpu, canary?.candidate]) {
      if (!image) continue;
      const { digest, manifest_sha256 } = image;
      const hashes = pairs.get(digest) ?? new Set<string>();
      hashes.add(manifest_sha256);
      pairs.set(digest, hashes);
    }
  }
  return { version: results.at(-1)?.version ?? 0, pairs };
}

async function bindingsOf(db: D1Database): Promise<ReleaseBindings> {
  const last = await db
    .prepare("SELECT version FROM compute_policy ORDER BY version DESC LIMIT 1")
    .first<{ version: number }>();
  const version = last?.version ?? 0;
  const cached = histories.get(db);
  if (cached && cached.version >= version) return cached.read;
  const entry = { version, read: readBindings(db) };
  histories.set(db, entry);
  try {
    const result = await entry.read;
    entry.version = Math.max(version, result.version);
    return result;
  } catch (err) {
    if (histories.get(db) === entry) histories.delete(db);
    throw err;
  }
}

export type BoundObject = { kind: "unbound" } | ({ kind: "bound" } & VerifiedRelease) | RefusedRead;

/** Admission is inert under “A pipeline release is a manifest stored under its image digest, and the owner policy names the current one”. */
export async function boundObject(env: ReleaseEnv, digest: string): Promise<BoundObject> {
  const hashes = (await bindingsOf(env.DB)).pairs.get(digest);
  if (!hashes) return { kind: "unbound" };
  const read = await verifiedObject(env, digest, (hash) => hashes.has(hash));
  return read.kind === "verified" ? { ...read, kind: "bound", [verifiedReleaseBrand]: true } : read;
}

interface RunRelease {
  recipe: string;
  version: string;
  imageDigest: string | null;
}

/** Terminal exits belong to the manifest of the image the job ran. */
export async function runTerminalExits(env: ReleaseEnv, run: RunRelease) {
  const release = run.imageDigest ? await boundObject(env, run.imageDigest) : undefined;
  if (release?.kind === "refused") return release;
  const entry =
    release?.kind === "bound" && release.manifest.format === MANIFEST_V1
      ? release.manifest.recipes[run.recipe]
      : undefined;
  const exits = entry?.version === run.version ? entry.terminalExits : undefined;
  return {
    kind: "exits" as const,
    exits: exits ?? findRecipe(run.recipe)?.terminalEntryExits ?? [],
  };
}

type RunRecipe =
  | { kind: "recipe"; recipe: ComputeRecipe }
  | { kind: "unknown"; word?: ReadFailure }
  | { kind: "later"; word: ReadFailure; retryable: true };

/** Resolve a run against its job's bound release, including historical canaries. */
export async function runRecipe(
  env: ReleaseEnv,
  run: RunRelease,
  binding?: BoundObject,
): Promise<RunRecipe> {
  const release =
    run.imageDigest === null ? undefined : (binding ?? (await boundObject(env, run.imageDigest)));
  if (release?.kind === "refused") {
    return release.retryable
      ? { kind: "later", word: release.word, retryable: true }
      : { kind: "unknown", word: release.word };
  }
  const entry = release?.kind === "bound" ? release.manifest.recipes[run.recipe] : undefined;
  const recipe =
    entry?.version === run.version ? manifestRecipe(run.recipe, entry) : fallbackRecipe(run.recipe);
  return recipe === null ? { kind: "unknown" } : { kind: "recipe", recipe };
}

type RunCheckpointMap =
  | { kind: "map"; map: readonly RecipeCheckpoint[] }
  | { kind: "none" }
  | { kind: "release_recipe_mismatch" }
  | { kind: "refused"; word: ReadFailure };

/** A release read failure is retryable even when an unknown historical recipe version is final. */
export async function resolveRunCheckpointMap(
  env: ReleaseEnv,
  run: RunRelease,
  binding?: BoundObject,
): Promise<RunCheckpointMap> {
  if (run.imageDigest) {
    const release = binding ?? (await boundObject(env, run.imageDigest));
    if (release.kind === "refused") return release;
    if (release.kind === "bound") {
      const entry = release.manifest.recipes[run.recipe];
      if (entry?.version === run.version) {
        return { kind: "map", map: frozenCheckpoints(entry.checkpoints) };
      }
      return { kind: "release_recipe_mismatch" };
    }
  }
  const map = recipeCheckpointMap(run.recipe, run.version);
  return map === null ? { kind: "none" } : { kind: "map", map };
}
