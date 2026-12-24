/** CI TIER: unit-pure. Fixture text and shared contract only. */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { currentManifest } from "../backend/src/services/pipeline-release";
import { RECIPE_TRAITS } from "../shared/compute-recipes";
import vectors from "../shared/contract/pipeline-manifest-vectors.v1.json";
import {
  MANIFEST_V0,
  MANIFEST_V1,
  PIPELINE_MANIFEST_PREDICATE_TYPE,
  manifestSha256,
  manifestText,
  parseManifest,
  parseManifestPredicate,
  parseManifestV0,
  releaseDiff,
} from "../shared/contract/pipeline-release";

const baseline = await currentManifest({}, null);

const print = (name: string) =>
  readFileSync(new URL(`./fixtures/pipeline-release/${name}.print.txt`, import.meta.url), "utf8");
const cpu = print("v0.1.12-cpu");
const cuda = print("v0.1.12-cuda");
const unseen = print("engine-unseen");
const v1 = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes")?.text ?? "";

function parsed(text: string) {
  const result = parseManifestV0(text);
  if (!result.ok) throw new Error(result.field);
  return result.manifest;
}

test("reads the v0.1.12 CPU and synthetic CUDA prints", () => {
  expect(parsed(cpu).flavor).toBe("cpu");
  expect(parsed(cuda)).toEqual({ ...parsed(cpu), flavor: "cuda" });
  expect(parsed(cpu).recipes["nemar-ica"]?.version).toBe("1.0.0-b6");
});

test("format dispatch preserves the version 0 fixture and exposes version 1 terminal exits", () => {
  const prior = parseManifestV0(cuda);
  expect(parseManifest(MANIFEST_V0, cuda)).toEqual(prior);
  expect(parsed(cuda).recipes["nemar-ica"]?.terminalExits).toBeUndefined();
  const result = parseManifest(MANIFEST_V1, v1);
  if (!result.ok) throw new Error(JSON.stringify(result));
  expect(result.manifest.format).toBe(MANIFEST_V1);
  expect(result.manifest.recipes["nemar-floor"]?.terminalExits).toEqual([3, 7]);
  expect(result.manifest.recipes["nemar-ica"]?.terminalExits).toEqual([3, 7, 17]);
});

test("the predicate keeps exact text, rejects extra fields and verifies its manifest hash", async () => {
  expect(PIPELINE_MANIFEST_PREDICATE_TYPE).toBe(
    "https://nemar.org/attestations/pipeline-manifest/v1",
  );
  const predicate = {
    manifest_text: v1,
    manifest_sha256: await manifestSha256(v1),
    sif_digest: `sha256:${"a".repeat(64)}`,
  };
  expect(await parseManifestPredicate(predicate)).toEqual({ ok: true, predicate });
  expect(
    await parseManifestPredicate({ ...predicate, image_digest: predicate.sif_digest }),
  ).toEqual({ ok: false, reason: "invalid_predicate" });
  expect(await parseManifestPredicate({ ...predicate, manifest_text: ` ${v1}` })).toEqual({
    ok: false,
    reason: "predicate_hash_differs",
  });
});

test("hashes the original UTF-8 after removing exactly one final newline", async () => {
  const text = manifestText(cpu);
  expect(await manifestSha256(text)).toBe(
    createHash("sha256").update(cpu.slice(0, -1)).digest("hex"),
  );
  expect(manifestText(`${cpu}\n`)).toBe(cpu);
  expect(manifestText(text)).toBe(text);
});

test("rejects non-JSON at the manifest field", () => {
  expect(parseManifestV0("not JSON")).toEqual({ ok: false, field: "manifest" });
});

test("accepts an engine of exactly 64 printable ASCII characters", () => {
  const suffix = "~".repeat(56);
  const manifest = parsed(JSON.stringify({ ...JSON.parse(cpu), eegprep: suffix }));
  expect(manifest.recipes["nemar-ica"]?.engine).toBe(`eegprep@${suffix}`);
});

test.each([
  ["unknown flavor", "flavor", { flavor: "gpu" }],
  ["65-character engine", "eegprep", { eegprep: "1".repeat(57) }],
  ["ESC in the engine", "eegprep", { eegprep: "\u001b[31m0.6.0" }],
  ["non-ASCII engine text", "eegprep", { eegprep: "é" }],
  ["empty registry", "recipes", { recipes: {} }],
  [
    "invalid version label",
    "recipes",
    { recipes: { ...JSON.parse(cpu).recipes, "nemar-ica": "1.0 b6" } },
  ],
  ["missing input name", "inputs", { inputs: { "nemar-floor": ["bids"] } }],
  [
    "unsupported input",
    "inputs",
    { inputs: { ...JSON.parse(cpu).inputs, "nemar-ica": ["bids", "zarr", "edf"] } },
  ],
  [
    "repeated input",
    "inputs",
    { inputs: { ...JSON.parse(cpu).inputs, "nemar-ica": ["bids", "bids"] } },
  ],
  [
    "stored checkpoint",
    "checkpoints",
    {
      checkpoints: {
        ...JSON.parse(cpu).checkpoints,
        "nemar-ica": [{ checkpoint: "stored", steps: ["ica"] }],
      },
    },
  ],
  [
    "out-of-order checkpoints",
    "checkpoints",
    {
      checkpoints: {
        ...JSON.parse(cpu).checkpoints,
        "nemar-ica": [
          { checkpoint: "quality", steps: ["qc"] },
          { checkpoint: "import", steps: ["load"] },
        ],
      },
    },
  ],
  [
    "step in two checkpoints",
    "checkpoints",
    {
      checkpoints: {
        ...JSON.parse(cpu).checkpoints,
        "nemar-ica": [
          { checkpoint: "import", steps: ["load"] },
          { checkpoint: "quality", steps: ["load"] },
        ],
      },
    },
  ],
  [
    "empty checkpoint steps",
    "checkpoints",
    {
      checkpoints: {
        ...JSON.parse(cpu).checkpoints,
        "nemar-ica": [{ checkpoint: "import", steps: [] }],
      },
    },
  ],
  [
    "a repeated step in one checkpoint",
    "checkpoints",
    {
      checkpoints: {
        ...JSON.parse(cpu).checkpoints,
        "nemar-ica": [{ checkpoint: "import", steps: ["load", "load"] }],
      },
    },
  ],
] as const)("refuses %s and names the field", (_name, field, patch) => {
  expect(parseManifestV0(JSON.stringify({ ...JSON.parse(cpu), ...patch }))).toEqual({
    ok: false,
    field,
  });
});

test("diffs the captured print and an unseen engine against the compiled registry", () => {
  const actual = releaseDiff(baseline, parsed(cpu));
  expect(actual.refusals).toEqual([]);
  // The epic's repin already matches the v0.1.12 CPU engine.
  expect(actual.changes.every((change) => !change.fields.includes("engine"))).toBe(true);
  expect(actual.changes).toContainEqual(
    expect.objectContaining({ recipe: "nemar-floor", fields: expect.arrayContaining(["version"]) }),
  );
  const changed = releaseDiff(baseline, parsed(unseen));
  expect(changed.refusals).toEqual([]);
  for (const recipe of ["nemar-ica", "nemar-floor"]) {
    expect(changed.changes).toContainEqual(
      expect.objectContaining({ recipe, fields: expect.arrayContaining(["engine", "version"]) }),
    );
  }
});

test("refuses unknown and missing recipes and inputs outside the compiled offer", () => {
  const good = parsed(cpu);
  const { "nemar-ica": ica, ...recipes } = good.recipes;
  if (!ica) throw new Error("fixture lacks nemar-ica");
  expect(
    releaseDiff(baseline, { ...good, recipes: { ...good.recipes, "nemar-x": ica } }).refusals,
  ).toEqual(["unknown_recipe"]);
  expect(releaseDiff(baseline, { ...good, recipes }).refusals).toEqual(["missing_recipe"]);
  const narrow = RECIPE_TRAITS.map((recipe) =>
    recipe.name === "nemar-ica" ? { ...recipe, inputs: ["bids"] as const } : recipe,
  );
  expect(releaseDiff(good, good, narrow).refusals).toEqual(["input_not_offered"]);
});
