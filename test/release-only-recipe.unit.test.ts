/** CI TIER: unit-pure. Parses local manifests and checks the first-party recipe traits. */
import { expect, test } from "bun:test";
import { RECIPE_TRAITS, findRecipe, recipeTraits } from "../shared/compute-recipes";
import { COMPUTE_RECIPE_NAME_RE } from "../shared/contract/compute";
import { parseManifestV0, parseManifestV1 } from "../shared/contract/pipeline-release";

const fixture = await Bun.file(
  new URL("./fixtures/pipeline-release/v0.1.12-import-cuda.print.txt", import.meta.url),
).text();

test("the release owns nemar-import and the Worker bounds its traits", () => {
  const result = parseManifestV0(fixture);
  if (!result.ok) throw new Error(result.field);
  expect(result.manifest.recipes["nemar-import"]).toMatchObject({
    version: "1.0.0-b1",
    inputs: ["bids", "zarr"],
    checkpoints: [{ checkpoint: "import", steps: ["load"] }],
  });
  expect(recipeTraits("nemar-import")).toEqual({
    name: "nemar-import",
    appId: "nemar-launch",
    appVersion: "1.0.0",
    partition: "shared",
    nodes: 1,
    gpus: 0,
    cores: 4,
    memoryMb: 16384,
    minutes: 360,
    inputs: ["bids", "zarr"],
    autoDispatch: false,
    placeholder: false,
    eligibility: "eeg",
    terminalEntryExits: [],
    executors: ["tapis", "runner"],
  });
  expect(recipeTraits("acme-erp")).toBeNull();
  expect(findRecipe("nemar-import")).toBeNull();
});

test("every name accepted by recipeTraits fits COMPUTE_RECIPE_NAME_RE", () => {
  const names = [...RECIPE_TRAITS.map(({ name }) => name), "nemar-import", "nemar-", "acme-x"];
  for (let code = 0; code <= 255; code++) {
    const char = String.fromCharCode(code);
    for (const length of [0, 56, 57, 58]) {
      names.push(`nemar-${"a".repeat(length)}${char}`);
      names.push(`nemar-${char}${"a".repeat(length)}`);
    }
  }
  for (const name of names) {
    if (recipeTraits(name)) expect(name).toMatch(COMPUTE_RECIPE_NAME_RE);
  }
});

test.each([
  "Nemar-x",
  "9nemar",
  "nemar_x",
  "acme-erp",
  `nemar-${"a".repeat(59)}`,
  "nemar-im-port",
  "nemar-fl-oor",
])("first-party manifest names refuse %s", (name) => {
  const data = JSON.parse(fixture);
  if (name === "nemar-fl-oor") {
    // Only the compiled entry reserves this label. The manifest does not offer nemar-floor.
    delete data.recipes["nemar-floor"];
    delete data.inputs["nemar-floor"];
    delete data.checkpoints["nemar-floor"];
  }
  data.recipes[name] = data.recipes["nemar-import"];
  data.inputs[name] = data.inputs["nemar-import"];
  data.checkpoints[name] = data.checkpoints["nemar-import"];
  expect(parseManifestV0(JSON.stringify(data))).toEqual({ ok: false, field: "recipes" });
  const pipelines = Object.entries(data.recipes).map(([id, version]) => ({
    id,
    version,
    engine: `eegprep@${data.eegprep}`,
    checkpoints: data.checkpoints[id],
    inputs: data.inputs[id],
    terminal_exits: {},
  }));
  expect(
    parseManifestV1(
      JSON.stringify({
        format: "nemar.pipeline-manifest.v1",
        provider: "nemar",
        release: "0.1.12",
        source: { repository: "nemarOrg/nemar-process", commit: "1".repeat(40) },
        contract: { launch_spec: 3, progress: 1 },
        flavor: "cuda",
        pipelines,
      }),
    ),
  ).toEqual({ ok: false, reason: "recipes" });
});
