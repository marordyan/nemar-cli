/** CI TIER: unit-pure. Offline schema, conformance and diff vectors. */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020";
import { RECIPE_TRAITS } from "../shared/compute-recipes";
import { LAUNCHER_EXIT_FIRST, LAUNCHER_FAILURE_CODES } from "../shared/compute-state";
import vectors from "../shared/contract/pipeline-manifest-vectors.v1.json";
import schema from "../shared/contract/pipeline-manifest.v1.schema.json";
import {
  MANIFEST_V1,
  classifyReleaseDiff,
  detectManifestFormat,
  parseManifest,
  parseManifestV1,
  parsePortableManifestV1,
} from "../shared/contract/pipeline-release";
import diffVectors from "../shared/contract/pipeline-release-diff-vectors.json";
import workerDiffExpected from "./fixtures/pipeline-release/first-party-diff-expectations.json";

const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

// Consumers apply these checks after validating the portable JSON Schema.
type Shape = {
  provider: string;
  pipelines: {
    id: string;
    checkpoints: { checkpoint: string; steps: string[] }[];
    terminal_exits: Record<string, string>;
  }[];
};
function conformanceProblem(text: string, { provider, pipelines }: Shape): string | null {
  if (/[\r\n]/.test(text)) return "manifest";
  if (new Set(pipelines.map(({ id }) => id)).size !== pipelines.length) return "duplicate_pipeline";
  const checkpoints = schema.$defs.checkpoint.properties.checkpoint.enum;
  for (const { id, checkpoints: entries, terminal_exits } of pipelines) {
    if (id.split("-")[0] !== provider) return "pipeline_provider_differs";
    const order = entries.map(({ checkpoint }) => checkpoints.indexOf(checkpoint));
    if (order.slice(1).some((rank, i) => rank <= (order[i] ?? -1))) return "checkpoint_order";
    const steps = entries.flatMap(({ steps }) => [...new Set(steps)]);
    if (new Set(steps).size !== steps.length) return "step_in_two_checkpoints";
    const exits = Object.keys(terminal_exits).map(Number);
    if (exits.includes(0)) return "exit_zero";
    if (exits.some((exit) => exit >= 10 && exit <= 16)) return "launcher_exit";
  }
  return null;
}

test("the published v1 schema has its pinned SHA-256", () => {
  const path = new URL("../shared/contract/pipeline-manifest.v1.schema.json", import.meta.url);
  expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(
    "852f5aea54c91de944ea5b012c471ae694fda79e79101604e3f12b9ef754834b",
  );
});

test("the published v1 vectors have their pinned SHA-256", () => {
  const path = new URL("../shared/contract/pipeline-manifest-vectors.v1.json", import.meta.url);
  expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(
    "f4712014c2786d3af5ece79a66a0a9cfc89a88d183728a8454b39ec1297d340e",
  );
});

test("the launcher failure exits still end at 16", () => {
  expect(
    LAUNCHER_EXIT_FIRST + LAUNCHER_FAILURE_CODES.length - 1,
    "The launcher failure range changed. Update the manifest v1 schema comment and conformance rules.",
  ).toBe(16);
});

test.each(vectors.valid)("$name passes schema validation and the parser", ({ text }) => {
  const raw = JSON.parse(text);
  expect(validate(raw), JSON.stringify(validate.errors)).toBe(true);
  expect(conformanceProblem(text, raw as Shape)).toBeNull();
  expect(parsePortableManifestV1(text).ok).toBe(true);
  if (raw.provider === "nemar") expect(parseManifestV1(text).ok).toBe(true);
});

const semanticReasons = new Set([
  "manifest",
  "pipeline_provider_differs",
  "duplicate_pipeline",
  "checkpoint_order",
  "step_in_two_checkpoints",
  "launcher_exit",
]);

test.each(vectors.invalid)("$name fails conformance and the parser", ({ text, reason }) => {
  const raw = JSON.parse(text);
  const schemaValid = validate(raw);
  expect(schemaValid, JSON.stringify(validate.errors)).toBe(semanticReasons.has(reason));
  if (schemaValid) expect(conformanceProblem(text, raw as Shape)).toBe(reason);
  expect(parsePortableManifestV1(text)).toEqual({ ok: false, reason });
});

function parsed(text: string) {
  const format = detectManifestFormat(text);
  const result =
    format === MANIFEST_V1 ? parsePortableManifestV1(text) : parseManifest(format, text);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.manifest;
}

test.each(diffVectors)("$name classifies the release diff in order", (vector) => {
  // Both current compiled recipes offer both inputs. Narrow the traits for the refusal vector.
  const overrides: Record<string, string[]> | undefined = vector.current.compiled_inputs;
  const registry = RECIPE_TRAITS.map((recipe) => {
    const offered = overrides?.[recipe.name];
    return offered
      ? { ...recipe, inputs: recipe.inputs.filter((kind) => offered.includes(kind)) }
      : recipe;
  });
  expect(
    classifyReleaseDiff(parsed(vector.current.text), parsed(vector.candidate), {
      registry,
      firstParty: false,
    }),
  ).toEqual(vector.expected);
});

test.each(workerDiffExpected)(
  "$name also has a first-party Worker verdict",
  ({ name, expected }) => {
    const vector = diffVectors.find((entry) => entry.name === name);
    if (!vector) throw new Error(`Missing published inputs for ${name}`);
    expect(
      classifyReleaseDiff(parsed(vector.current.text), parsed(vector.candidate), {
        registry: RECIPE_TRAITS,
        firstParty: true,
      }),
    ).toEqual(expected);
  },
);
