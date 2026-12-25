/**
 * The recipe registry of NEMAR's pipeline dispatch (epic #2005 phase A6, #2011; ADR 0118).
 *
 * The registry's numbers are initial and the owner adjusts them, so what is pinned is not a value
 * but a shape: every entry is a valid job under the strict `JobSpecSchema` and inside the partition
 * table; the command line a recipe job gets is an absolute argument vector that fits the launch
 * specification; the image digest argument is read back exactly or not at all; and the recipe's own
 * record is read only in the shape the recipe writes. The module is pure and import-free, and the
 * test reads its source to hold it to that.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { legacyCheckpointMaps } from "../backend/src/services/pipeline-release-resolve";
import {
  type ComputeRecipe,
  INPUT_DIGEST_SCHEME_V3,
  INPUT_STORES_FILE_LISTS,
  NEMAR_ICA_GATED_EXITS,
  PIPELINE_LIVE_STAMP_STATES,
  PIPELINE_STAMP_STATES,
  RECIPE_DATASET_ROOT,
  RECIPE_IMAGE_DIGEST_FLAG,
  RECIPE_INPUTS,
  RECIPE_INPUT_EXECUTOR,
  RECIPE_PLACEHOLDER_REFUSAL,
  RECIPE_PLUGIN_STEPS,
  RECIPE_PRE_CHECKS,
  RECIPE_PRODUCT_DIR,
  RECIPE_TRAITS,
  RECIPE_ZARR_STEPS,
  RECORD_STEP,
  type RecipeExecutor,
  type RecipeInput,
  STAMP_INPUT_FIELDS,
  STAMP_REFUSAL_REASONS,
  STANDARD_CHECKPOINTS,
  STORED_CHECKPOINT,
  checkpointMapAt,
  checkpointOfStep,
  declaredCheckpoints,
  defaultInput,
  findRecipe,
  isNothingToProcess,
  placeholderRefusal,
  readRecipeRecord,
  recipeArguments,
  recipeCommand,
  recipeImageDigestArg,
  recipeLabel,
  recipeRequiredOutputs,
  recipeRunsInput,
  recipeRunsOn,
  stampInputFields,
} from "../shared/compute-recipes";
import {
  SIGNAL_FILE_SUFFIX,
  SIGNAL_SAMPLE_BYTES,
  isSignalFile,
  jobByteBound,
  recipeSignalBytes,
  signalStoreBytes,
} from "../shared/compute-recipes";
import {
  COMPUTE_MAX_OUTPUT_FILES,
  JobSpecSchema,
  LAUNCHER_OUTPUTS_DIR,
  PARTITIONS,
  type PartitionName,
  estimateSuMilli,
} from "../shared/contract/compute";
import { launchSpecFits } from "../shared/contract/compute-launch";
import { PROGRESS_STEP_RE } from "../shared/contract/compute-progress";
import { INPUT_DIGEST_V3_FORMAT } from "../shared/contract/derivatives";
import { parseManifest } from "../shared/contract/pipeline-release";
import { PLUGIN_CHECKPOINTS, PLUGIN_NAME_RE } from "../shared/contract/plugin-manifest";
import {
  frozenCheckpointMap,
  frozenRecipe,
  frozenRecipes,
  requiredFrozenRecipe,
} from "./helpers/frozen-recipes";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/example/nemar-python@${DIGEST}`;

function specOf(recipe: (typeof RECIPE_TRAITS)[number], over: Record<string, unknown> = {}) {
  return JobSpecSchema.parse({
    name: `${recipe.name} nm000104 v1.0.2`,
    runtime: "image",
    image: IMAGE,
    recipe: recipe.name,
    command: recipeCommand(recipe),
    args: recipeArguments({ datasetId: "nm000104", tag: "v1.0.2", imageDigest: DIGEST }),
    datasets: [{ id: "nm000104", version: "v1.0.2" }],
    partition: recipe.partition,
    nodes: recipe.nodes,
    cores: recipe.cores,
    ...(recipe.memoryMb === undefined ? {} : { memory_mb: recipe.memoryMb }),
    gpus: recipe.gpus,
    minutes: recipe.minutes,
    ...over,
  });
}

describe("the registry", () => {
  test("names are unique, and each is a recipe name the job schema takes", () => {
    const names = RECIPE_TRAITS.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("nemar-floor");
    expect(names).toContain("nemar-ica");
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  });

  test("the floor is automatic on a CPU partition, the ICA is not and needs a GPU", () => {
    const floor = findRecipe("nemar-floor");
    const ica = findRecipe("nemar-ica");
    expect(floor).toMatchObject({ autoDispatch: true, partition: "shared", gpus: 0 });
    expect(ica).toMatchObject({ autoDispatch: false, partition: "gpu-shared" });
    expect(PARTITIONS[ica?.partition as PartitionName].pool).toBe("gpu");
    expect(ica?.gpus).toBeGreaterThanOrEqual(1);
  });

  test("nemar-floor and nemar-ica are each ONE entry for both inputs and both executors (MUTATION: leave zarr or runner out of nemar-ica)", () => {
    for (const name of ["nemar-floor", "nemar-ica"]) {
      expect([name, findRecipe(name)?.inputs, findRecipe(name)?.executors]).toEqual([
        name,
        ["bids", "zarr"],
        ["tapis", "runner"],
      ]);
    }
    // The transition name is gone from the registry.
    expect(findRecipe("nemar-floor-zarr")).toBeNull();
    expect(RECIPE_TRAITS.map((r) => r.name)).toEqual(["nemar-floor", "nemar-ica"]);
  });

  test("nemar-floor's outputs are desc-nemarfloor_* for both inputs, and no label of the transition name remains", () => {
    const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
    expect(recipeLabel(floor)).toBe("nemarfloor");
    expect(recipeRequiredOutputs(floor)).toEqual({
      record: "product/desc-nemarfloor_signalJourney.json",
      table: "product/desc-nemarfloor_recordings.tsv",
    });
    for (const recipe of RECIPE_TRAITS) expect(recipeLabel(recipe)).not.toContain("zarr");
  });

  test("every input a recipe lists is a word of the shared list, and the list is the stamp column's", () => {
    for (const recipe of RECIPE_TRAITS) {
      expect(recipe.inputs.length).toBeGreaterThan(0);
      expect(new Set(recipe.inputs).size).toBe(recipe.inputs.length);
      for (const input of recipe.inputs) expect(RECIPE_INPUTS).toContain(input);
    }
    expect(RECIPE_INPUTS).toEqual(["bids", "zarr"]);
  });

  test("nemar-ica is no longer a placeholder (lifted 2026-11-27): an administrator's run, BIDS on Tapis and Zarr on a runner, never automatic (MUTATION: set it back)", () => {
    const ica = findRecipe("nemar-ica");
    expect(ica?.placeholder).toBe(false);
    expect([ica?.autoDispatch, ica?.executors, ica?.inputs]).toEqual([
      false,
      ["tapis", "runner"],
      ["bids", "zarr"],
    ]);
    expect(findRecipe("nemar-floor")?.placeholder).toBeFalsy();
  });

  test("placeholderRefusal refuses a recipe whose entry says placeholder, and only that (MUTATION: read a missing flag as a placeholder; drop the check)", () => {
    const floor = findRecipe("nemar-floor");
    if (floor === null) throw new Error("no nemar-floor");
    // A registry entry as a future placeholder would be written: the floor's, with the flag set.
    const future = Object.freeze({ ...floor, name: "nemar-future", placeholder: true });
    expect(placeholderRefusal(future)).toBe(RECIPE_PLACEHOLDER_REFUSAL);
    expect(RECIPE_PLACEHOLDER_REFUSAL).toBe("recipe_placeholder");
    expect(placeholderRefusal({ ...floor, placeholder: false })).toBeNull();
    const { placeholder: _absent, ...unflagged } = floor;
    expect(placeholderRefusal(unflagged as typeof floor)).toBeNull();
  });

  test("findRecipe is exact: no case fold, no trim, and a non-string is none", () => {
    for (const bad of ["Nemar-Floor", " nemar-floor", "nemar-floor ", "", null, undefined, 7, {}]) {
      expect(findRecipe(bad)).toBeNull();
    }
    expect(findRecipe("nemar-floor")?.name).toBe("nemar-floor");
    // Own properties only: nothing is looked up by a prototype key.
    expect(findRecipe("constructor")).toBeNull();
  });

  for (const recipe of frozenRecipes) {
    describe(recipe.name, () => {
      test("is a valid job under the strict schema and fits the launch specification", () => {
        const spec = specOf(recipe);
        expect(spec.recipe).toBe(recipe.name);
        expect(launchSpecFits(spec)).toBe(true);
      });

      test("is inside the partition table: the pool matches and the ceiling holds", () => {
        const partition = PARTITIONS[recipe.partition as PartitionName];
        expect(partition).toBeDefined();
        // A partition with a ceiling is offered to people too; NEMAR's own jobs may exceed none of it
        // by default, so the entry fits its ceiling where it has one.
        if (partition.ceiling) {
          expect(recipe.nodes).toBeLessThanOrEqual(partition.ceiling.maxNodes);
          expect(recipe.cores).toBeLessThanOrEqual(partition.ceiling.maxCoresPerNode);
          expect(recipe.gpus).toBeLessThanOrEqual(partition.ceiling.maxGpusPerNode);
          expect(recipe.minutes).toBeLessThanOrEqual(partition.ceiling.maxMinutes);
        }
        expect(estimateSuMilli(specOf(recipe))).toBeGreaterThan(0);
      });

      test("its version and engine are plain words the stamp's columns take", () => {
        expect(recipe.version).toMatch(/^[0-9A-Za-z._+-]{1,64}$/);
        expect(recipe.engine).toMatch(/^[0-9A-Za-z._+@-]{1,64}$/);
      });

      test("every plugin step sits in its last declared checkpoint, where a skipped plugin cannot break the cascade (ADR 0134 amendment of 2026-11-26)", () => {
        const plugins: readonly string[] = RECIPE_PLUGIN_STEPS;
        const last = recipe.checkpoints[recipe.checkpoints.length - 1];
        for (const c of recipe.checkpoints) {
          for (const step of c.steps) {
            if (plugins.includes(step))
              expect([step, c.checkpoint]).toEqual([step, last.checkpoint]);
          }
        }
      });

      test("its required outputs are under the product directory and named by its label", () => {
        const out = recipeRequiredOutputs(recipe);
        const label = recipeLabel(recipe);
        expect(out.record).toBe(`product/desc-${label}_signalJourney.json`);
        expect(out.table).toBe(`product/desc-${label}_recordings.tsv`);
        // The product directory the arguments name is that prefix under the launcher's outputs.
        expect(RECIPE_PRODUCT_DIR).toBe(`/${LAUNCHER_OUTPUTS_DIR}/product`);
      });
    });
  }

  test("the stamp's live states are a subset of its states", () => {
    for (const s of PIPELINE_LIVE_STAMP_STATES) {
      expect((PIPELINE_STAMP_STATES as readonly string[]).includes(s)).toBe(true);
    }
  });
});

type ImagePrint = { provenance: string; image: string; version: unknown };
type CUDAImagePrint = ImagePrint & {
  manifest_sha256: string;
  manifest_text: string;
  source_commit: string;
};

/** The v0.1.12 CPU image's print, frozen as a version 0 manifest fixture; never regenerated. */
const IMAGE_VERSION = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "nemar-recipe-version.json"), "utf8"),
) as ImagePrint;
const V012_CPU_DIGEST = "8fd1328b6454dbb6d3d9fc334808a5f9617165c92c82db91a03bad6ba19217ef";

/**
 * What the signed nemar-process v0.1.14 CPU image (digest a83873071da1...) printed as `nemar-recipe version`
 * (#3235). Its tuples are the frozen table's current b7 entries. It is not the image `COMPUTE_RUNTIME_IMAGE` pins:
 * that is one CUDA image for every recipe.
 */
const RELEASED_IMAGE_VERSION = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "nemar-recipe-version-v0.1.14.json"), "utf8"),
) as ImagePrint;
const V014_CPU_DIGEST = "a83873071da18cc494a35f95808ebe9b242726a2a311779b74c719d42f843f93";

/** The signed v0.1.16 CUDA image's attested pipeline manifest, recorded without editing its text. */
const CUDA_IMAGE_VERSION = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "nemar-recipe-version-v0.1.16-cuda.json"), "utf8"),
) as CUDAImagePrint;
const V016_CUDA_DIGEST = "5c2e233abd828ae306c76659c9281a951102bd551c48ce6c457c200b04e6befd";
const V016_CUDA_MANIFEST_SHA256 =
  "925ba10ce0f0c781992524bfa678fbf707b1db6f0fa12a3a117c06a33188f38c";

/** The print parses as the expected manifest frozen at `version`. */
function expectFrozenManifest(
  text: string,
  version: "1.0.0-b6" | "1.0.0-b7",
  flavor: "cpu" | "cuda" = "cpu",
  format: "nemar.recipe-version.v0" | "nemar.pipeline-manifest.v1" = "nemar.recipe-version.v0",
) {
  const parsed = parseManifest(format, text);
  if (!parsed.ok) throw new Error(`Invalid ${format} print`);
  const expected = Object.fromEntries(
    frozenRecipes.map((release) => {
      const { name } = release;
      return [
        name,
        {
          version,
          engine: release.engine,
          inputs: findRecipe(name)?.inputs,
          checkpoints: checkpointMapAt(release, version),
        },
      ];
    }),
  );
  const recipes = Object.fromEntries(
    Object.entries(parsed.manifest.recipes).map(([name, recipe]) => [
      name,
      {
        version: recipe.version,
        engine: recipe.engine,
        inputs: recipe.inputs,
        checkpoints: recipe.checkpoints,
      },
    ]),
  );
  expect({ format: parsed.manifest.format, flavor: parsed.manifest.flavor, recipes }).toEqual({
    format,
    flavor,
    recipes: expected,
  });
}

test("the entire frozen release table matches the epic base", () => {
  const table = Object.fromEntries(
    legacyCheckpointMaps().map(({ name }) => {
      const { version, engine, checkpoints, retired } = requiredFrozenRecipe(name);
      return [name, { version, engine, checkpoints, retired }];
    }),
  );
  expect(table).toEqual({
    "nemar-floor": {
      version: "1.0.0-b7",
      engine: "eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51",
      checkpoints: [
        {
          checkpoint: "import",
          steps: ["load", "signal_channels"],
        },
        {
          checkpoint: "preprocess",
          steps: [
            "flatline",
            "drift",
            "line_noise_measure",
            "line_noise",
            "qc_amplitude",
            "bad_channels",
            "bad_windows",
          ],
        },
        {
          checkpoint: "quality",
          steps: ["qc", "signal"],
        },
      ],
      retired: [
        {
          version: "1.0.0-b3",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
              ],
            },
            {
              checkpoint: "quality",
              steps: ["qc"],
            },
          ],
        },
        {
          version: "1.0.0-b4",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
              ],
            },
            {
              checkpoint: "quality",
              steps: ["qc"],
            },
          ],
        },
        {
          version: "1.0.0-b5",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
              ],
            },
            {
              checkpoint: "quality",
              steps: ["qc"],
            },
          ],
        },
        {
          version: "1.0.0-b6",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
              ],
            },
            {
              checkpoint: "quality",
              steps: ["qc", "signal"],
            },
          ],
        },
      ],
    },
    "nemar-ica": {
      version: "1.0.0-b7",
      engine: "eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51",
      checkpoints: [
        {
          checkpoint: "import",
          steps: ["load", "signal_channels"],
        },
        {
          checkpoint: "preprocess",
          steps: [
            "floor_decisions",
            "flatline",
            "drift",
            "line_noise_measure",
            "line_noise",
            "qc_amplitude",
            "bad_channels",
            "bad_windows",
            "qc",
            "ica_eligibility",
            "iclabel_locations",
            "asr",
            "reref",
          ],
        },
        {
          checkpoint: "ica",
          steps: ["ica"],
        },
        {
          checkpoint: "iclabel",
          steps: ["iclabel"],
        },
        {
          checkpoint: "quality",
          steps: ["nemar-quality", "nemar-spectrum"],
        },
      ],
      retired: [
        {
          version: "1.0.0-b3",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "floor_decisions",
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
                "qc",
                "ica_eligibility",
                "iclabel_locations",
                "asr",
                "reref",
              ],
            },
            {
              checkpoint: "ica",
              steps: ["ica"],
            },
            {
              checkpoint: "iclabel",
              steps: ["iclabel"],
            },
            {
              checkpoint: "quality",
              steps: ["nemar-quality", "nemar-spectrum"],
            },
          ],
        },
        {
          version: "1.0.0-b4",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "floor_decisions",
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
                "qc",
                "ica_eligibility",
                "iclabel_locations",
                "asr",
                "reref",
              ],
            },
            {
              checkpoint: "ica",
              steps: ["ica"],
            },
            {
              checkpoint: "iclabel",
              steps: ["iclabel"],
            },
            {
              checkpoint: "quality",
              steps: ["nemar-quality", "nemar-spectrum"],
            },
          ],
        },
        {
          version: "1.0.0-b5",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "floor_decisions",
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
                "qc",
                "ica_eligibility",
                "iclabel_locations",
                "asr",
                "reref",
              ],
            },
            {
              checkpoint: "ica",
              steps: ["ica"],
            },
            {
              checkpoint: "iclabel",
              steps: ["iclabel"],
            },
            {
              checkpoint: "quality",
              steps: ["nemar-quality", "nemar-spectrum"],
            },
          ],
        },
        {
          version: "1.0.0-b6",
          checkpoints: [
            {
              checkpoint: "import",
              steps: ["load", "signal_channels"],
            },
            {
              checkpoint: "preprocess",
              steps: [
                "floor_decisions",
                "flatline",
                "drift",
                "line_noise_measure",
                "line_noise",
                "qc_amplitude",
                "bad_channels",
                "bad_windows",
                "qc",
                "ica_eligibility",
                "iclabel_locations",
                "asr",
                "reref",
              ],
            },
            {
              checkpoint: "ica",
              steps: ["ica"],
            },
            {
              checkpoint: "iclabel",
              steps: ["iclabel"],
            },
            {
              checkpoint: "quality",
              steps: ["nemar-quality", "nemar-spectrum"],
            },
          ],
        },
      ],
    },
  });
});

describe("the frozen release values match the image prints", () => {
  test("the recorded image prints frozen versions, engine, inputs and checkpoint maps", () => {
    expect(IMAGE_VERSION.provenance).toContain(
      "the v0.1.12 print, whose b6 tuples are the frozen table's retired entries",
    );
    expect(IMAGE_VERSION.image).toMatch(new RegExp(`@sha256:${V012_CPU_DIGEST}$`));
    expectFrozenManifest(JSON.stringify(IMAGE_VERSION.version), "1.0.0-b6");
  });

  test("the released v0.1.14 image prints the frozen table's current versions, engine, inputs and checkpoint maps (MUTATION: one printed version one step off)", () => {
    expect(RELEASED_IMAGE_VERSION.provenance).toContain("from the v0.1.14 SIF verbatim");
    expect(RELEASED_IMAGE_VERSION.image).toMatch(new RegExp(`@sha256:${V014_CPU_DIGEST}$`));
    // Every frozen recipe's current version is b7, the version this image prints (checked below).
    for (const release of frozenRecipes)
      expect([release.name, release.version]).toEqual([release.name, "1.0.0-b7"]);
    expectFrozenManifest(JSON.stringify(RELEASED_IMAGE_VERSION.version), "1.0.0-b7");
  });

  test("the signed v0.1.16 CUDA image prints the frozen table (MUTATION: one printed recipe version one step off)", () => {
    expect(CUDA_IMAGE_VERSION.provenance).toContain("2026-12-18 UTC");
    expect(CUDA_IMAGE_VERSION.provenance).toContain("gh attestation verify");
    expect(CUDA_IMAGE_VERSION.provenance).toContain("nemar admin compute release show");
    expect(CUDA_IMAGE_VERSION.provenance).toContain(
      "https://nemar.org/attestations/pipeline-manifest/v1",
    );
    expect(CUDA_IMAGE_VERSION.provenance).toContain("image-nemar-python.yml");
    expect(CUDA_IMAGE_VERSION.provenance).toContain("actions/runs/50068743507");
    expect(CUDA_IMAGE_VERSION.image).toMatch(new RegExp(`@sha256:${V016_CUDA_DIGEST}$`));
    const manifest = JSON.parse(CUDA_IMAGE_VERSION.manifest_text) as {
      release: string;
      source: { commit: string };
    };
    expect(manifest.source.commit).toBe(CUDA_IMAGE_VERSION.source_commit);
    expect(manifest.release).toBe("0.1.16");
    expect(manifest).toEqual(CUDA_IMAGE_VERSION.version);
    expect(CUDA_IMAGE_VERSION.manifest_sha256).toBe(V016_CUDA_MANIFEST_SHA256);
    expect(
      createHash("sha256").update(CUDA_IMAGE_VERSION.manifest_text, "utf8").digest("hex"),
    ).toBe(V016_CUDA_MANIFEST_SHA256);
    for (const release of frozenRecipes)
      expect([release.name, release.version]).toEqual([release.name, "1.0.0-b7"]);
    expectFrozenManifest(
      CUDA_IMAGE_VERSION.manifest_text,
      "1.0.0-b7",
      "cuda",
      "nemar.pipeline-manifest.v1",
    );
  });

  test("the captured v0.1.12 print matches the frozen maps for its retired b6 recipes", () => {
    const text = readFileSync(
      join(import.meta.dir, "fixtures/pipeline-release/v0.1.12-cpu.print.txt"),
      "utf8",
    );
    expectFrozenManifest(text, "1.0.0-b6");
  });

  test("nemar-ica's engine names no device: the device is the run's", () => {
    const engine = requiredFrozenRecipe("nemar-ica").engine;
    expect(engine).not.toContain("device");
    expect(engine).not.toMatch(/\b(cuda|gpu)\b/i);
  });

  test("nemar-ica asks for one GPU as a ceiling and 16384 MB (MUTATION: gpus 0; memoryMb removed)", () => {
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    expect([ica.gpus, ica.memoryMb]).toEqual([1, 16384]);
  });

  test("minutes is card SZ's measurement of 2026-11 and nemar-ica's memoryMb holds five fits at once by the recipe's own estimate (MUTATION: memoryMb one step off)", () => {
    const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    // The floor: need 124 minutes, under the 360 kept. nemar-ica: need 786 minutes, to 840; five fits of
    // H = ceil(1.25 * (1521 + 88 * 8654250 / 2^20)) = 2810 MiB plus 256 need 14306, so 16384 (ADR 0147, amendment 2026-12-05).
    expect([floor.minutes, floor.memoryMb]).toEqual([360, 16384]);
    expect([ica.minutes, ica.memoryMb]).toEqual([840, 16384]);
  });
});

describe("which input runs where", () => {
  const EXECUTORS: RecipeExecutor[] = ["tapis", "runner"];

  test("the table pairs exactly bids with tapis and zarr with runner (MUTATION: bids also on a runner)", () => {
    expect(RECIPE_INPUT_EXECUTOR).toEqual({ bids: ["tapis"], zarr: ["runner"] });
    for (const input of RECIPE_INPUTS) {
      for (const executor of EXECUTORS) {
        const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
        const pair = `${input}/${executor}`;
        expect([pair, recipeRunsInput(floor, input, executor)]).toEqual([
          pair,
          (input === "bids") === (executor === "tapis"),
        ]);
      }
    }
    expect(Object.isFrozen(RECIPE_INPUT_EXECUTOR)).toBe(true);
    expect(Object.isFrozen(RECIPE_INPUT_EXECUTOR.bids)).toBe(true);
  });

  test("an executor's default input is bids on tapis and zarr on a runner", () => {
    expect(defaultInput("tapis")).toBe("bids");
    expect(defaultInput("runner")).toBe("zarr");
    // The default is always an input the executor runs.
    for (const executor of EXECUTORS) {
      expect(RECIPE_INPUT_EXECUTOR[defaultInput(executor)]).toContain(executor);
    }
  });

  test("a recipe runs only the inputs it lists, even on the executor that runs them", () => {
    // Every recipe of the registry lists both inputs now, so a synthetic entry that lists one shows the decision.
    const bidsOnly = { inputs: ["bids"] } as const;
    expect(recipeRunsInput(bidsOnly, "bids", "tapis")).toBe(true);
    expect(recipeRunsInput(bidsOnly, "zarr", "runner")).toBe(false);
    expect(recipeRunsInput({ inputs: [] }, "bids", "tapis")).toBe(false);
    // The registry: nemar-ica reads each input on the executor that runs it, and on no other.
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    expect([
      recipeRunsInput(ica, "bids", "tapis"),
      recipeRunsInput(ica, "zarr", "runner"),
      recipeRunsInput(ica, "bids", "runner"),
      recipeRunsInput(ica, "zarr", "tapis"),
    ]).toEqual([true, true, false, false]);
  });
});

describe("where a recipe may run", () => {
  test("a recipe runs only on the executors it lists (MUTATION: always true)", () => {
    // A synthetic entry that lists both inputs and one executor: the registry has no such recipe now, so the
    // decision is shown on its own, and the route, the dispatch and the dry run each take it at their call site.
    const tapisOnly = { inputs: ["bids", "zarr"], executors: ["tapis"] } as const;
    expect(recipeRunsOn(tapisOnly, "tapis")).toBe(true);
    expect(recipeRunsOn(tapisOnly, "runner")).toBe(false);
    expect(recipeRunsOn({ executors: ["runner"] }, "tapis")).toBe(false);
    expect(recipeRunsOn({ executors: [] }, "tapis")).toBe(false);
    expect(recipeRunsOn({ executors: ["tapis", "runner"] }, "runner")).toBe(true);
    // The input decision is separate: listing an input does not make an executor list it.
    expect(recipeRunsInput(tapisOnly, "zarr", "runner")).toBe(true);
    expect(recipeRunsOn(tapisOnly, "runner")).toBe(false);
    // The registry: nemar-floor and nemar-ica list both.
    const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    expect([recipeRunsOn(floor, "tapis"), recipeRunsOn(floor, "runner")]).toEqual([true, true]);
    expect([recipeRunsOn(ica, "tapis"), recipeRunsOn(ica, "runner")]).toEqual([true, true]);
  });
});

describe("the command", () => {
  test("a BIDS run's command is what it always was; any other input adds --input after the name", () => {
    expect(recipeCommand({ name: "nemar-floor" })).toEqual(["nemar-recipe", "run", "nemar-floor"]);
    expect(recipeCommand({ name: "nemar-floor" }, "bids")).toEqual([
      "nemar-recipe",
      "run",
      "nemar-floor",
    ]);
    expect(recipeCommand({ name: "nemar-floor" }, "zarr")).toEqual([
      "nemar-recipe",
      "run",
      "nemar-floor",
      "--input",
      "zarr",
    ]);
  });
});

describe("the arguments", () => {
  const args = recipeArguments({ datasetId: "nm000104", tag: "v1.0.2", imageDigest: DIGEST });

  test("are an absolute argument vector: the dataset where the launcher binds it, the product under outputs", () => {
    expect(recipeCommand({ name: "nemar-floor" })).toEqual(["nemar-recipe", "run", "nemar-floor"]);
    expect(args).toEqual([
      "--dataset-dir",
      `${RECIPE_DATASET_ROOT}/nm000104`,
      "--out",
      RECIPE_PRODUCT_DIR,
      "--dataset-id",
      "nm000104",
      "--dataset-version",
      "v1.0.2",
      RECIPE_IMAGE_DIGEST_FLAG,
      DIGEST,
    ]);
    // No variable is expanded by a shell, so none may appear.
    for (const a of args) expect(a).not.toMatch(/[$`]/);
  });

  test("a whole-dataset run selects every recording: it names none", () => {
    expect(args).not.toContain("--recording");
  });

  test("the arguments are within the job schema's argument bounds (64 of 1,024 characters)", () => {
    expect(args.length).toBeLessThanOrEqual(64);
    for (const a of args) expect(a.length).toBeLessThanOrEqual(1024);
  });

  test("the image digest is read back exactly", () => {
    expect(recipeImageDigestArg(args)).toBe(DIGEST);
  });

  test("a missing flag, a malformed value, a missing value and a second flag are all none", () => {
    expect(recipeImageDigestArg([])).toBeNull();
    expect(recipeImageDigestArg(["--dataset-dir", "/data/x"])).toBeNull();
    expect(recipeImageDigestArg([RECIPE_IMAGE_DIGEST_FLAG])).toBeNull();
    for (const bad of [
      "sha256:abc",
      `sha256:${"A".repeat(64)}`,
      `sha1:${"a".repeat(64)}`,
      `${DIGEST} `,
      `${"a".repeat(64)}`,
    ]) {
      expect(recipeImageDigestArg([RECIPE_IMAGE_DIGEST_FLAG, bad])).toBeNull();
    }
    expect(
      recipeImageDigestArg([
        RECIPE_IMAGE_DIGEST_FLAG,
        DIGEST,
        RECIPE_IMAGE_DIGEST_FLAG,
        `sha256:${"b".repeat(64)}`,
      ]),
    ).toBeNull();
    // The value that follows another flag is not this flag's.
    expect(recipeImageDigestArg(["--out", RECIPE_IMAGE_DIGEST_FLAG])).toBeNull();
  });
});

describe("the recipe's own record", () => {
  const record = (over: Record<string, unknown> = {}) => ({
    extensions: {
      nemar: {
        recipe: { id: "nemar-floor", version: "1.0.0" },
        engine: { package: "eegprep", version: "0.5.0" },
        counts: { discovered: 3, succeeded: 2, failed: 1, skipped: 0 },
        ...over,
      },
    },
  });

  test("gives the recipe, its version, the engine and the count of recordings that succeeded, and bids when it names no input", () => {
    expect(readRecipeRecord(record())).toEqual({
      recipe: "nemar-floor",
      version: "1.0.0",
      engine: "eegprep@0.5.0",
      succeeded: 2,
      inputKind: "bids",
    });
  });

  test("names the input it read: the kind of its input block, a plain word", () => {
    expect(readRecipeRecord(record({ input: { kind: "zarr" } }))?.inputKind).toBe("zarr");
    expect(readRecipeRecord(record({ input: { kind: "bids" } }))?.inputKind).toBe("bids");
    // A block with no kind says what an absent block says: bids.
    expect(readRecipeRecord(record({ input: {} }))?.inputKind).toBe("bids");
    // Another word is read as it is: the Worker compares it with the stamp's input and holds the tuple.
    expect(readRecipeRecord(record({ input: { kind: "parquet" } }))?.inputKind).toBe("parquet");
    // Anything that is not a plain word is not a record.
    for (const kind of ["", "zarr store", 7, null, {}, "z".repeat(65)]) {
      expect([kind, readRecipeRecord(record({ input: { kind } }))]).toEqual([kind, null]);
    }
    // A block that is not an object is not the shape the recipe writes.
    for (const input of ["zarr", 7, null, []]) {
      expect([input, readRecipeRecord(record({ input }))]).toEqual([input, null]);
    }
  });

  test("is none unless every field is in the shape the recipe writes", () => {
    for (const bad of [
      null,
      "x",
      [],
      {},
      { extensions: {} },
      { extensions: { nemar: {} } },
      record({ recipe: { id: "nemar-floor" } }),
      record({ recipe: { id: "nemar floor", version: "1.0.0" } }),
      record({ recipe: { id: "nemar-floor", version: "1.0/0" } }),
      record({ engine: { package: "eegprep" } }),
      record({ engine: { package: "eeg prep", version: "0.5.0" } }),
      record({ counts: {} }),
      record({ counts: { succeeded: -1 } }),
      record({ counts: { succeeded: 1.5 } }),
      record({ counts: { succeeded: "2" } }),
    ]) {
      expect(readRecipeRecord(bad)).toBeNull();
    }
  });

  test("is none when package@version would not fit the stamp's 64-character engine column", () => {
    const engine = (version: number) =>
      record({ engine: { package: "e".repeat(10), version: "1".repeat(version) } });
    // package + "@" + version: 64 characters fit, 65 do not.
    expect(readRecipeRecord(engine(53))?.engine).toHaveLength(64);
    expect(readRecipeRecord(engine(54))).toBeNull();
  });

  test("takes no text a record could use to put anything else into a stamp", () => {
    const hostile = record({ recipe: { id: "a".repeat(80), version: "1.0.0" } });
    expect(readRecipeRecord(hostile)).toBeNull();
  });
});

describe("what a run read, for the stamp", () => {
  const SHA = `sha256:${"ab".repeat(32)}`;
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const READER = "eegprep-lean@0.3.1+89abcdef0123456789abcdef0123456789abcdef";
  const STORES = ["sub-01/eeg/a.edf", "sub-02/eeg/b.edf"];
  const rows = (paths: unknown[]) =>
    paths.map((path) => ({ path, group: "eeg", content_sha256: "cd".repeat(32) }));
  /** A Zarr record that read every store it was given in full, unless `over` says otherwise. */
  const zarrRecord = (
    over: {
      reader?: unknown;
      engine?: unknown;
      digest?: unknown;
      stores?: unknown;
      content?: unknown;
      unread?: unknown;
    } = {},
  ) => ({
    extensions: {
      nemar: {
        dataset: { id: "nm000104", source_commit: COMMIT },
        reader: "reader" in over ? over.reader : READER,
        input: {
          kind: "zarr",
          zarr_engine_version: "engine" in over ? over.engine : "0.4.2",
          input_digest: "digest" in over ? over.digest : SHA,
          stores: "stores" in over ? over.stores : STORES,
          stores_content: "content" in over ? over.content : rows(STORES),
          stores_unread: "unread" in over ? over.unread : [],
        },
      },
    },
  });
  const bidsRecord = (sourceCommit: unknown = COMMIT) => ({
    extensions: { nemar: { dataset: { id: "nm000104", source_commit: sourceCommit } } },
  });

  test("a Zarr record gives the reader, the Zarr engine and the input digest as stated", () => {
    expect(stampInputFields(zarrRecord(), "zarr")).toEqual({
      reader: READER,
      input_engine: "0.4.2",
      input_digest: SHA,
      refused: [],
      reasons: {},
      absent: [],
    });
  });

  test("a BIDS record gives the git digest of its source commit, and no reader or Zarr engine", () => {
    expect(stampInputFields(bidsRecord(), "bids")).toEqual({
      reader: null,
      input_engine: null,
      input_digest: `git:${COMMIT}`,
      refused: [],
      reasons: {},
      absent: [],
    });
    // A BIDS stamp never takes what a Zarr block says, and a Zarr stamp never takes the commit.
    expect(stampInputFields(zarrRecord(), "bids")).toMatchObject({
      reader: null,
      input_engine: null,
      input_digest: `git:${COMMIT}`,
    });
    expect(stampInputFields(bidsRecord(), "zarr")).toMatchObject({
      input_digest: null,
      absent: ["reader", "input_engine", "input_digest"],
    });
  });

  test("a value that does not fit its column is left null and named, never stored (the column rules, each)", () => {
    const refused = (over: Parameters<typeof zarrRecord>[0], field: string) => {
      const got = stampInputFields(zarrRecord(over), "zarr");
      expect([over, got.refused]).toEqual([over, [field]]);
      expect(got.reasons).toEqual({ [field]: "bad_shape" });
      expect(got[field as (typeof STAMP_INPUT_FIELDS)[number]]).toBeNull();
      expect(got.absent).toEqual([]);
    };
    for (const reader of [
      "",
      "x".repeat(129),
      "eegprep lean",
      "eegprep-lean@1/2",
      "é",
      7,
      {},
      [],
    ]) {
      refused({ reader }, "reader");
    }
    for (const engine of ["", "x".repeat(129), "0.4 2", "0.4/2", 7, {}]) {
      refused({ engine }, "input_engine");
    }
    for (const digest of [
      "",
      SHA.toUpperCase(),
      SHA.slice(1),
      `${SHA}0`,
      `sha256:${"g".repeat(64)}`,
      `sha512:${"a".repeat(64)}`,
      // A git digest is the BIDS form: a Zarr record may not claim it.
      `git:${COMMIT}`,
      7,
      {},
    ]) {
      refused({ digest }, "input_digest");
    }
    // The longest value the column holds is stored.
    expect(stampInputFields(zarrRecord({ reader: "r".repeat(128) }), "zarr").reader).toHaveLength(
      128,
    );
    // A BIDS source commit is 40 lowercase hexadecimal digits, or it is refused.
    for (const bad of [
      "",
      COMMIT.toUpperCase(),
      COMMIT.slice(1),
      `${COMMIT}0`,
      "z".repeat(40),
      7,
    ]) {
      const got = stampInputFields(bidsRecord(bad), "bids");
      expect([bad, got.refused, got.reasons]).toEqual([
        bad,
        ["input_digest"],
        { input_digest: "bad_shape" },
      ]);
    }
  });

  test("a Zarr digest is stored only when the record shows it covers every store (each condition, MUTATION: skip one)", () => {
    const refusal = (over: Parameters<typeof zarrRecord>[0]) => {
      const got = stampInputFields(zarrRecord(over), "zarr");
      // Whatever the record says, the other two fields are stored as before.
      expect([got.reader, got.input_engine]).toEqual([READER, "0.4.2"]);
      return [got.input_digest, got.refused, got.reasons.input_digest];
    };
    // All three hold: stored, in any order of the rows, and when the stores are listed in another order.
    expect(refusal({})).toEqual([SHA, [], undefined]);
    expect(refusal({ content: rows([...STORES].reverse()) })).toEqual([SHA, [], undefined]);
    expect(refusal({ stores: [...STORES].reverse() })).toEqual([SHA, [], undefined]);
    // stores_unread: anything but an empty list. A stand-in record of a run that left two stores unread, with
    // a digest that looks right, has none.
    for (const unread of [["HUGE", "MISSING"], ["HUGE"], 2, 0, "", null, undefined, {}]) {
      expect([unread, refusal({ unread })]).toEqual([
        unread,
        [null, ["input_digest"], "stores_unread"],
      ]);
    }
    // stores_content: a non-empty list of rows that each have a path.
    // An empty list of rows is no content even when the run named no stores either (the two lists agree and
    // cover nothing): the digest of nothing is not the digest of an input.
    expect(refusal({ stores: [], content: [] })).toEqual([
      null,
      ["input_digest"],
      "no_stores_content",
    ]);
    for (const content of [[], "all", 3, null, undefined, [{ group: "eeg" }], [null], rows([7])]) {
      expect([content, refusal({ content })]).toEqual([
        content,
        [null, ["input_digest"], "no_stores_content"],
      ]);
    }
    // The paths of the rows are the stores the run named, each once.
    for (const [content, stores] of [
      [rows(STORES.slice(0, 1)), STORES],
      [rows([...STORES, "sub-03/eeg/c.edf"]), STORES],
      [rows(["x.edf", "y.edf"]), STORES],
      [rows([STORES[0], STORES[0]]), STORES],
      [rows(STORES), STORES.slice(0, 1)],
      [rows(STORES), undefined],
      [rows(STORES), "sub-01"],
      [rows(STORES), [1, 2]],
      // A store named twice, and a row for it twice: the two lists agree, and still each store is once.
      [rows([STORES[0], STORES[0]]), [STORES[0], STORES[0]]],
    ] as const) {
      expect([content, stores, refusal({ content, stores })]).toEqual([
        content,
        stores,
        [null, ["input_digest"], "stores_differ"],
      ]);
    }
    // A digest that is not even well formed is refused for its shape, before coverage is asked.
    expect(refusal({ digest: SHA.toUpperCase(), unread: ["HUGE"] })).toEqual([
      null,
      ["input_digest"],
      "bad_shape",
    ]);
    // The reasons are a closed list of plain words.
    for (const reason of STAMP_REFUSAL_REASONS) expect(reason).toMatch(/^[a-z_]+$/);
  });

  /** A version 3 record (ADR 0123, amendment 2026-12-04): STORES read, plus one unread store, unless `over` says. */
  const UNREAD = "sub-03/eeg/c.edf";
  const v3Record = (over: Record<string, unknown> = {}) => {
    const record = zarrRecord({ stores: [...STORES, UNREAD], unread: [UNREAD] });
    const input = record.extensions.nemar.input as Record<string, unknown>;
    input.input_digest_scheme = INPUT_DIGEST_SCHEME_V3;
    input.stores_unread_rows = [{ path: UNREAD, group: "eeg", code: "read_failed" }];
    for (const [name, value] of Object.entries(over)) {
      if (value === undefined) delete input[name];
      else input[name] = value;
    }
    return record;
  };
  /** A version 3 record split as the recipe writes it: scalars in the record, the four lists in the file. */
  const v3Split = (over: Record<string, unknown> = {}) => {
    const record = v3Record(over);
    const input = record.extensions.nemar.input as Record<string, unknown>;
    const lists: Record<string, unknown> = {};
    for (const name of INPUT_STORES_FILE_LISTS) {
      if (Object.hasOwn(input, name)) lists[name] = input[name];
      delete input[name];
    }
    return { record, lists };
  };
  const v3Refusal = (over: Record<string, unknown> = {}) => {
    const { record, lists } = v3Split(over);
    const got = stampInputFields(record, "zarr", { kind: "ok", lists });
    expect([got.reader, got.input_engine]).toEqual([READER, "0.4.2"]);
    return [got.input_digest, got.refused, got.reasons.input_digest];
  };

  test("a version 3 record reads its lists from the per-store file only, and without the file has no digest (MUTATION: read the record's own lists)", () => {
    const { record, lists } = v3Split();
    const reason = (stores?: Parameters<typeof stampInputFields>[2]) =>
      stampInputFields(record, "zarr", stores).reasons.input_digest;
    expect(reason({ kind: "ok", lists })).toBeUndefined();
    expect(reason(undefined)).toBe("stores_file_unreadable");
    expect(reason({ kind: "refused", word: "stores_file_mismatch" })).toBe("stores_file_mismatch");
    expect(reason({ kind: "refused", word: "stores_file_unreadable" })).toBe(
      "stores_file_unreadable",
    );
    // Lists the record itself still carries are ignored: the file's are the ones checked.
    const inline = v3Record().extensions.nemar.input as Record<string, unknown>;
    const both = v3Split().record;
    Object.assign(both.extensions.nemar.input, {
      stores: inline.stores,
      stores_content: inline.stores_content,
      stores_unread: inline.stores_unread,
      stores_unread_rows: inline.stores_unread_rows,
    });
    expect(
      stampInputFields(both, "zarr", { kind: "ok", lists: { ...lists, stores: STORES } }).reasons
        .input_digest,
    ).toBe("stores_differ");
  });

  test("the scheme constant is the contract's version 3 format", () => {
    expect(INPUT_DIGEST_SCHEME_V3).toBe(INPUT_DIGEST_V3_FORMAT);
  });

  test("a version 3 record that left stores unread keeps its digest when read and unread rows cover the stores (MUTATION: keep version 2's unread rule for it)", () => {
    expect(v3Refusal()).toEqual([SHA, [], undefined]);
    // Every store read is version 3 too, with no unread rows.
    expect(v3Refusal({ stores: STORES, stores_unread: [], stores_unread_rows: [] })).toEqual([
      SHA,
      [],
      undefined,
    ]);
    // The order of either list is not read.
    expect(
      v3Refusal({
        stores: [UNREAD, ...[...STORES].reverse()],
        stores_content: rows([...STORES].reverse()),
      }),
    ).toEqual([SHA, [], undefined]);
  });

  test("a version 2 record (no scheme) with an unread store is refused as before (MUTATION: read every record as version 3)", () => {
    const record = v3Record({ input_digest_scheme: undefined });
    const got = stampInputFields(record, "zarr");
    expect([got.input_digest, got.reasons.input_digest]).toEqual([null, "stores_unread"]);
  });

  test("a version 3 record is refused for each way it does not cover its stores (each condition, MUTATION: skip one)", () => {
    const refusedWith = (over: Record<string, unknown>, word: string) =>
      expect([over, v3Refusal(over)]).toEqual([over, [null, ["input_digest"], word]]);
    for (const scheme of ["nemar.input-digest.v2", "nemar.input-digest.v4", "", null, 3]) {
      refusedWith({ input_digest_scheme: scheme }, "digest_scheme_unknown");
    }
    // At least one read row: a run that read nothing has nothing to key.
    refusedWith(
      {
        stores: [UNREAD],
        stores_content: [],
      },
      "no_stores_content",
    );
    for (const content of ["all", null, undefined, [{ group: "eeg" }], [null]]) {
      refusedWith({ stores_content: content }, "no_stores_content");
    }
    // The unread rows and the unread list name the same stores.
    for (const over of [
      { stores_unread_rows: undefined },
      { stores_unread_rows: "x" },
      { stores_unread_rows: [{ group: "eeg", code: "read_failed" }] },
      { stores_unread_rows: [UNREAD] },
      { stores_unread: undefined },
      { stores_unread: [] },
      { stores_unread: [7] },
      { stores_unread: [STORES[0]] },
      { stores_unread: [UNREAD, UNREAD] },
      { stores_unread_rows: [], stores: STORES },
    ]) {
      refusedWith(over, "unread_rows_differ");
    }
    // Read and unread together are the stores, each once: none missing, none extra, none both.
    for (const over of [
      { stores: STORES },
      { stores: [...STORES, UNREAD, "sub-04/eeg/d.edf"] },
      { stores: undefined },
      { stores: [1, 2, 3] },
      { stores_content: rows([...STORES, UNREAD]), stores: [...STORES, UNREAD, UNREAD] },
      { stores_content: rows([STORES[0], STORES[0]]), stores: [STORES[0], STORES[0], UNREAD] },
    ]) {
      refusedWith(over, "stores_differ");
    }
    // A transient code is the derivative store's word, not the stamp's: the stamp keeps the digest.
    expect(
      v3Refusal({ stores_unread_rows: [{ path: UNREAD, group: "eeg", code: "out_of_memory" }] }),
    ).toEqual([SHA, [], undefined]);
  });

  test("a field the record does not state is null and named absent, not refused", () => {
    expect(stampInputFields({}, "zarr")).toEqual({
      reader: null,
      input_engine: null,
      input_digest: null,
      refused: [],
      reasons: {},
      absent: ["reader", "input_engine", "input_digest"],
    });
    expect(stampInputFields(zarrRecord({ reader: null, digest: undefined }), "zarr")).toMatchObject(
      {
        reader: null,
        input_digest: null,
        absent: ["reader", "input_digest"],
      },
    );
    // A BIDS record names no source commit when the Worker dispatched it (the recipe is not given one): the
    // null digest is the expected case, so it is neither absent nor refused.
    for (const record of [
      null,
      {},
      bidsRecord(null),
      { extensions: { nemar: { dataset: { id: "nm000104" } } } },
    ]) {
      expect(stampInputFields(record, "bids")).toEqual({
        reader: null,
        input_engine: null,
        input_digest: null,
        refused: [],
        reasons: {},
        absent: [],
      });
    }
  });

  test("every value it returns fits the migration's column, whatever the record says", () => {
    const columns = {
      reader: /^[0-9A-Za-z._+@-]{1,128}$/,
      input_engine: /^[0-9A-Za-z._+@-]{1,128}$/,
      input_digest: /^(sha256:[0-9a-f]{64}|git:[0-9a-f]{40})$/,
    };
    const hostile = ["'; DROP TABLE x; --", "a\nb", "../../etc", " ", "%00", "é".repeat(5)];
    for (const text of hostile) {
      for (const input of RECIPE_INPUTS as readonly RecipeInput[]) {
        const got = stampInputFields(
          zarrRecord({ reader: text, engine: text, digest: text }),
          input,
        );
        for (const field of STAMP_INPUT_FIELDS) {
          const value = got[field];
          expect([text, field, value === null || columns[field].test(value)]).toEqual([
            text,
            field,
            true,
          ]);
        }
      }
    }
  });
});

describe("the module", () => {
  test("is pure and import-free", () => {
    const src = readFileSync(join(import.meta.dir, "../shared/compute-recipes.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(src).not.toMatch(/^\s*import\b/m);
    expect(src).not.toMatch(/\bfetch\s*\(|Date\.now|Math\.random|process\./);
  });
});

// ADR 0134 decision 2 (epic #2324 phase 2): each recipe version declares its checkpoints and the steps
// that map to each. The step lists below are nemar-process's `STEP_ORDER` plus its `PRE_CHECKS` and, for
// nemar-ica, its `PLUGINS`, in map order (nemar_floor/steps.py and, for nemar-ica, the floor's steps it re-runs
// then nemar_ica/steps.py), written out a second time so a change on either side is a change here.
describe("checkpoint maps (ADR 0134)", () => {
  const FLOOR_STEP_ORDER = [
    "load",
    "signal_channels",
    "flatline",
    "drift",
    "line_noise_measure",
    "line_noise",
    "qc_amplitude",
    "bad_channels",
    "bad_windows",
    "qc",
  ];
  const ICA_STEP_ORDER = [
    ...FLOOR_STEP_ORDER.slice(0, 2),
    "floor_decisions",
    ...FLOOR_STEP_ORDER.slice(2),
    "ica_eligibility",
    "iclabel_locations",
    "asr",
    "reref",
    "ica",
    "iclabel",
    "nemar-quality",
    "nemar-spectrum",
  ];

  test("the standard checkpoints and stored are the ADR's, in order, with no figures (ADR 0137)", () => {
    expect([...STANDARD_CHECKPOINTS]).toEqual([
      "import",
      "preprocess",
      "ica",
      "iclabel",
      "quality",
      "stored",
    ]);
    expect(STANDARD_CHECKPOINTS as readonly string[]).not.toContain("figures");
    expect(STORED_CHECKPOINT).toBe("stored");
  });

  test("the plugin steps are nemar-quality then nemar-spectrum, and every plugin checkpoint is a standard one", () => {
    expect([...RECIPE_PLUGIN_STEPS]).toEqual(["nemar-quality", "nemar-spectrum"]);
    for (const c of PLUGIN_CHECKPOINTS) {
      expect(STANDARD_CHECKPOINTS as readonly string[], c).toContain(c);
    }
  });

  test("nemar-floor maps exactly as the ADR says, its Zarr input's signal at quality after qc (ADR 0176; MUTATION: signal at preprocess)", () => {
    const floor = frozenRecipe("nemar-floor");
    expect([...RECIPE_ZARR_STEPS]).toEqual(["signal"]);
    expect(floor && checkpointOfStep(floor, "signal")).toBe("quality");
    expect(floor?.checkpoints.map((c) => [c.checkpoint, [...c.steps]])).toEqual([
      ["import", ["load", "signal_channels"]],
      [
        "preprocess",
        [
          "flatline",
          "drift",
          "line_noise_measure",
          "line_noise",
          "qc_amplitude",
          "bad_channels",
          "bad_windows",
        ],
      ],
      ["quality", ["qc", "signal"]],
    ]);
  });

  test("a Zarr-only step is a step word, mapped only in nemar-floor and never in nemar-ica, which writes no signal (ADR 0176 decision 2)", () => {
    const ica = frozenRecipe("nemar-ica");
    const zarrOnly: readonly string[] = RECIPE_ZARR_STEPS;
    for (const step of RECIPE_ZARR_STEPS) {
      expect(PROGRESS_STEP_RE.test(step), step).toBe(true);
      expect(ica ? checkpointOfStep(ica, step) : "no ica", step).toBeNull();
    }
    expect(ica?.checkpoints.flatMap((c) => c.steps).filter((s) => zarrOnly.includes(s))).toEqual(
      [],
    );
    // the step is neither a pre-check nor a plugin
    const others: readonly string[] = [...RECIPE_PRE_CHECKS, ...RECIPE_PLUGIN_STEPS];
    expect(RECIPE_ZARR_STEPS.filter((s) => others.includes(s))).toEqual([]);
  });

  test("nemar-ica maps its re-run qc to preprocess, then ica, iclabel, and its quality plugins at quality", () => {
    const ica = frozenRecipe("nemar-ica");
    expect(ica?.checkpoints.map((c) => c.checkpoint)).toEqual([
      "import",
      "preprocess",
      "ica",
      "iclabel",
      "quality",
    ]);
    expect(ica && checkpointOfStep(ica, "qc")).toBe("preprocess");
    expect(ica && checkpointOfStep(ica, "asr")).toBe("preprocess");
    expect(ica && checkpointOfStep(ica, "iclabel")).toBe("iclabel");
    expect(ica && checkpointOfStep(ica, "nemar-quality")).toBe("quality");
    expect(ica && checkpointOfStep(ica, "nemar-spectrum")).toBe("quality");
    expect(ica?.checkpoints.find((c) => c.checkpoint === "quality")?.steps).toEqual([
      "nemar-quality",
      "nemar-spectrum",
    ]);
    // the record is written after the plugins: its step counts at quality
    expect(ica && checkpointOfStep(ica, RECORD_STEP)).toBe("quality");
  });

  test("every recipe's own result limit is a whole number from 1 to the outputs ceiling (owner, 2026-11-23)", () => {
    for (const recipe of frozenRecipes) {
      const max = recipe.resultLimits?.maxFiles;
      if (max === undefined) continue;
      expect(Number.isSafeInteger(max), recipe.name).toBe(true);
      expect(max, recipe.name).toBeGreaterThanOrEqual(1);
      expect(max, recipe.name).toBeLessThanOrEqual(COMPUTE_MAX_OUTPUT_FILES);
    }
    expect(frozenRecipe("nemar-ica")?.resultLimits?.maxFiles).toBe(25_000);
    expect(frozenRecipe("nemar-floor")?.resultLimits?.maxFiles).toBe(25_000);
  });

  test("every plugin step is a step word and a plugin name, mapped only in nemar-ica, at quality", () => {
    for (const step of RECIPE_PLUGIN_STEPS) {
      expect(PROGRESS_STEP_RE.test(step), step).toBe(true);
      expect(PLUGIN_NAME_RE.test(step), step).toBe(true);
    }
    const ica = frozenRecipe("nemar-ica");
    const floor = frozenRecipe("nemar-floor");
    const plugins: readonly string[] = RECIPE_PLUGIN_STEPS;
    expect(ica?.checkpoints.flatMap((c) => c.steps).filter((s) => plugins.includes(s))).toEqual([
      ...RECIPE_PLUGIN_STEPS,
    ]);
    expect(floor?.checkpoints.flatMap((c) => c.steps).filter((s) => plugins.includes(s))).toEqual(
      [],
    );
    for (const step of RECIPE_PLUGIN_STEPS) {
      expect(ica ? checkpointOfStep(ica, step) : null).toBe("quality");
    }
  });

  test("every pre-check counts at preprocess, so a recording it refuses never passed a later checkpoint", () => {
    for (const recipe of frozenRecipes) {
      for (const step of recipe.checkpoints.flatMap((c) => c.steps)) {
        if ((RECIPE_PRE_CHECKS as readonly string[]).includes(step)) {
          expect(checkpointOfStep(recipe, step), `${recipe.name} ${step}`).toBe("preprocess");
        }
      }
    }
    const ica = frozenRecipe("nemar-ica");
    expect(ica && checkpointOfStep(ica, "floor_decisions")).toBe("preprocess");
    expect(ica && checkpointOfStep(ica, "ica_eligibility")).toBe("preprocess");
    expect(ica && checkpointOfStep(ica, "iclabel_locations")).toBe("preprocess");
    const floor = frozenRecipe("nemar-floor");
    expect(floor && checkpointOfStep(floor, "qc_amplitude")).toBe("preprocess");
  });

  test.each([
    ["nemar-floor", [...FLOOR_STEP_ORDER, ...RECIPE_ZARR_STEPS]],
    ["nemar-ica", ICA_STEP_ORDER],
  ])("every step of %s maps to exactly one checkpoint, in step order", (name, order) => {
    const recipe = frozenRecipe(name);
    if (!recipe) throw new Error(name);
    const mapped = recipe.checkpoints.flatMap((c) => c.steps);
    expect(mapped).toEqual(order);
    expect(new Set(mapped).size).toBe(mapped.length);
    for (const step of order) expect(checkpointOfStep(recipe, step)).not.toBeNull();
    expect(checkpointOfStep(recipe, "no_such_step")).toBeNull();
    // `record`, the recipe writing its own record, is a trailing pseudo-step: the last checkpoint.
    expect(mapped).not.toContain(RECORD_STEP);
    expect(checkpointOfStep(recipe, RECORD_STEP)).toBe(
      recipe.checkpoints[recipe.checkpoints.length - 1]?.checkpoint,
    );
  });

  test("checkpoints follow the standard order, never name stored, and each has a step", () => {
    for (const recipe of frozenRecipes) {
      const names = recipe.checkpoints.map((c) => c.checkpoint);
      expect(names).not.toContain(STORED_CHECKPOINT);
      const positions = names.map((n) => (STANDARD_CHECKPOINTS as readonly string[]).indexOf(n));
      expect(positions.every((p) => p >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      for (const c of recipe.checkpoints) expect(c.steps.length).toBeGreaterThan(0);
    }
  });

  test("declaredCheckpoints ends with stored", () => {
    const floor = frozenRecipe("nemar-floor");
    expect(floor && declaredCheckpoints(floor)).toEqual([
      "import",
      "preprocess",
      "quality",
      "stored",
    ]);
  });

  test("the map belongs to the registry's version only", () => {
    const floor = frozenRecipe("nemar-floor");
    expect(frozenCheckpointMap("nemar-floor", floor?.version)).toBe(floor?.checkpoints ?? null);
    expect(frozenCheckpointMap("nemar-floor", `${floor?.version}-other`)).toBeNull();
    expect(frozenCheckpointMap("no-such-recipe", "1.0.0")).toBeNull();
    expect(frozenCheckpointMap(undefined, undefined)).toBeNull();
  });
});

describe("nemar-ica's data-gate exit is terminal (nemar-process#150, #2584)", () => {
  const ica = frozenRecipe("nemar-ica");
  const floor = frozenRecipe("nemar-floor");
  if (ica === null || floor === null) throw new Error("the recipes are in the registry");
  const ended = (recipe: NonNullable<typeof ica>, exit: number) =>
    isNothingToProcess(recipe.terminalEntryExits, "runtime_error", "entry_failed", exit);

  test("17, the dataset the gate ruled out whole, ends nemar-ica's stamp, and 4 stays a failure", () => {
    expect(NEMAR_ICA_GATED_EXITS).toEqual({ 17: "ica_data_gated" });
    expect([...ica.terminalEntryExits].sort((a, b) => a - b)).toEqual([3, 7, 17]);
    expect([3, 7, 17].map((exit) => ended(ica, exit))).toEqual([true, true, true]);
    expect([4, 18].map((exit) => ended(ica, exit))).toEqual([false, false]);
  });

  test("the floor has no data gate: 17 is not terminal for it", () => {
    expect([...floor.terminalEntryExits].sort((a, b) => a - b)).toEqual([3, 7]);
    expect(ended(floor, 17)).toBe(false);
  });
});

describe("a retired recipe version keeps its checkpoint map (nemar-cli #2864)", () => {
  const floor = frozenRecipes.find(
    (r) => r.name === "nemar-floor",
  ) as (typeof frozenRecipes)[number];
  const OLD_MAP = [{ checkpoint: "import" as const, steps: ["load"] }];

  test("the current version reads the entry's map, a retired version its own, any other none (MUTATION: drop the retired lookup)", () => {
    const moved = {
      ...floor,
      version: "9.9.9",
      retired: [{ version: floor.version, checkpoints: OLD_MAP }],
    };
    expect(checkpointMapAt(moved, "9.9.9")).toBe(floor.checkpoints);
    expect(checkpointMapAt(moved, floor.version)).toBe(OLD_MAP);
    expect(checkpointMapAt(moved, "0.0.1")).toBeNull();
    expect(checkpointMapAt(floor, "0.0.1")).toBeNull();
  });

  test("the registry resolves its current versions, and every retired version it lists is not the current one", () => {
    for (const recipe of frozenRecipes) {
      expect(frozenCheckpointMap(recipe.name, recipe.version)).toBe(recipe.checkpoints);
      for (const old of recipe.retired ?? []) {
        expect(old.version).not.toBe(recipe.version);
        expect(frozenCheckpointMap(recipe.name, old.version)).toBe(old.checkpoints);
      }
    }
    expect(frozenCheckpointMap("no-such-recipe", "1.0.0")).toBeNull();
  });

  /**
   * The map a version before 1.0.0-b6 declared: the current map without the Zarr input's own steps
   * ({@link RECIPE_ZARR_STEPS}), which only nemar-floor's 1.0.0-b6 added. nemar-ica's map has none, so for it this
   * is the current map.
   */
  const beforeSignals = (recipe: (typeof frozenRecipes)[number]) => {
    const zarrOnly: readonly string[] = RECIPE_ZARR_STEPS;
    return recipe.checkpoints.map((c) => ({
      checkpoint: c.checkpoint,
      steps: c.steps.filter((s) => !zarrOnly.includes(s)),
    }));
  };

  for (const old of ["1.0.0-b3", "1.0.0-b4", "1.0.0-b5"]) {
    test(`${old} is retired with its map for nemar-floor and nemar-ica, which has no signal step (MUTATION: drop either recipe's retired ${old}; retire it with the current floor map)`, () => {
      for (const name of ["nemar-floor", "nemar-ica"]) {
        const recipe = frozenRecipes.find((r) => r.name === name) as (typeof frozenRecipes)[number];
        expect([name, recipe.version]).not.toEqual([name, old]);
        const map = frozenCheckpointMap(name, old);
        expect([name, map]).not.toEqual([name, null]);
        // it declared the current map without `signal`, so a stamp of it never counts a step it did not have
        expect([name, map]).toEqual([name, beforeSignals(recipe)]);
        expect([name, map?.flatMap((c) => c.steps)]).not.toContain("signal");
      }
    });
  }

  test("both recipes are at 1.0.0-b7 and retain their 1.0.0-b6 maps (MUTATION: drop either retired b6 map)", () => {
    const floor = frozenRecipe("nemar-floor") as (typeof frozenRecipes)[number];
    const ica = frozenRecipe("nemar-ica") as (typeof frozenRecipes)[number];
    expect([floor.version, ica.version]).toEqual(["1.0.0-b7", "1.0.0-b7"]);
    expect(frozenCheckpointMap("nemar-floor", "1.0.0-b6")).toEqual(floor.checkpoints);
    expect(frozenCheckpointMap("nemar-ica", "1.0.0-b6")).toEqual(ica.checkpoints);
    expect(frozenCheckpointMap("nemar-floor", "1.0.0-b5")).not.toEqual(floor.checkpoints);
    expect(frozenCheckpointMap("nemar-ica", "1.0.0-b5")).toEqual(ica.checkpoints);
    // a b5 floor recording that failed in qc counts where it did before the move, and b6 counts signal after it
    const b5 = { checkpoints: frozenCheckpointMap("nemar-floor", "1.0.0-b5") ?? [] };
    expect(checkpointOfStep(b5, "qc")).toBe("quality");
    expect(checkpointOfStep(b5, "signal")).toBeNull();
    expect(checkpointOfStep(floor, "signal")).toBe("quality");
  });
});

describe("derivative signals (ADR 0176; card SIG1c)", () => {
  const GIB = 1024 ** 3;
  /** Three stores of 64 channels whose `int16` level 0 sums to exactly 30 GiB: 3 * 64 * 83,886,080 * 2 bytes. */
  const THIRTY_GIB = Array.from({ length: 3 }, () => ({ channels: 64, samples: 83_886_080 }));

  test("a signal is a .bzx, one int16 sample is 2 bytes", () => {
    expect([SIGNAL_FILE_SUFFIX, SIGNAL_SAMPLE_BYTES]).toEqual([".bzx", 2]);
    expect(isSignalFile("product/sub-01/eeg/sub-01_task-rest_desc-nemarfloor_eeg.bzx")).toBe(true);
    for (const other of ["product/sub-01_qc.json", "product/a.bzx.json", "product/a.BZX"]) {
      expect([other, isSignalFile(other)]).toEqual([other, false]);
    }
  });

  test("the EEG stores' int16 level-0 bytes are the sum of channels * samples * 2 (MUTATION: drop the 2; size by the largest store)", () => {
    expect(signalStoreBytes(THIRTY_GIB)).toBe(30 * GIB);
    expect(
      signalStoreBytes([
        { channels: 32, samples: 1000 },
        { channels: 2, samples: 10 },
      ]),
    ).toBe(64_040);
    expect(signalStoreBytes([])).toBe(0);
  });

  test("a store whose size is unknown, no list, or a sum past a safe integer bounds nothing (MUTATION: sum the known stores)", () => {
    expect(signalStoreBytes([{ channels: 64, samples: 100 }, null])).toBeNull();
    expect(signalStoreBytes(null)).toBeNull();
    expect(signalStoreBytes(undefined)).toBeNull();
    expect(signalStoreBytes([{ channels: 2 ** 26, samples: 2 ** 27 }])).toBeNull();
  });

  test("only a recipe that writes signals, on the Zarr input, adds them (MUTATION: any input; any recipe)", () => {
    const floor = frozenRecipe("nemar-floor") as NonNullable<ReturnType<typeof frozenRecipe>>;
    expect(recipeSignalBytes({ signals: true }, "zarr", THIRTY_GIB)).toBe(30 * GIB);
    expect(recipeSignalBytes({ signals: true }, "bids", THIRTY_GIB)).toBeNull();
    expect(recipeSignalBytes({}, "zarr", THIRTY_GIB)).toBeNull();
    expect(recipeSignalBytes({ signals: true }, "zarr", [null])).toBeNull();
    // The backend's test seam stands for the entry's own flag.
    expect(recipeSignalBytes(floor, "zarr", THIRTY_GIB, true)).toBe(30 * GIB);
  });

  test("a job's bound is the policy's maxJobBytes plus its signal bytes: 20 GiB and 30 GiB are 50 GiB (MUTATION: the larger of the two)", () => {
    expect(jobByteBound(20 * GIB, 30 * GIB)).toBe(50 * GIB);
    expect(jobByteBound(20 * GIB, null)).toBe(20 * GIB);
    expect(jobByteBound(20 * GIB, 0)).toBe(20 * GIB);
  });

  test("no 1.0.0-b5 entry declares signals, and nemar-ica never does (ADR 0176 decisions 1 and 2; B6 declares the floor's)", () => {
    for (const recipe of frozenRecipes) {
      if (recipe.version === "1.0.0-b5" || recipe.name === "nemar-ica") {
        expect([recipe.name, recipe.signals === true]).toEqual([recipe.name, false]);
      }
    }
  });

  test("the current nemar-floor declares signals, and a recipe declares them exactly when its map counts a Zarr-only step (MUTATION: drop the floor's signals)", () => {
    const floor = frozenRecipe("nemar-floor") as NonNullable<ReturnType<typeof frozenRecipe>>;
    expect(floor.signals).toBe(true);
    const zarrOnly: readonly string[] = RECIPE_ZARR_STEPS;
    for (const recipe of frozenRecipes) {
      const counts = recipe.checkpoints.some((c) => c.steps.some((s) => zarrOnly.includes(s)));
      expect([recipe.name, recipe.signals === true]).toEqual([recipe.name, counts]);
    }
    // the floor's Zarr job adds its stores' int16 level-0 bytes; its archive job adds none
    expect(recipeSignalBytes(floor, "zarr", THIRTY_GIB)).toBe(30 * GIB);
    expect(recipeSignalBytes(floor, "bids", THIRTY_GIB)).toBeNull();
  });
});
