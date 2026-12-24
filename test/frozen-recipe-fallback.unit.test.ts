/** CI TIER: unit-pure. Reads checked-in TypeScript and the recipe traits. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { RECIPE_TRAITS, findRecipe } from "../shared/compute-recipes";
import { frozenRecipe } from "./helpers/frozen-recipes";

const root = join(import.meta.dir, "..");
const registry = "shared/compute-recipes.ts";
const resolver = "backend/src/services/pipeline-release-resolve.ts";
const promotion = "backend/src/services/pipeline-release.ts";
const backfill = "backend/src/services/compute-derivatives.ts";
const allowed = [
  // Owns the frozen table and resolves recipes and historical checkpoint maps.
  resolver,
  // Compares the incoming manifest against the pointerless baseline on the first promotion.
  promotion,
  // Fills in legacy derivative rows created before they carried a checkpoint map.
  backfill,
].sort();
const reader =
  /\b(?:fallbackRecipe|fallbackManifest|recipeCheckpointMap|FROZEN_RECIPE_RELEASES|legacyCheckpointMaps)\b/;
const source = (path: string) => readFileSync(join(root, path), "utf8");
const glob = new Bun.Glob("**/*.ts");
const files = ["backend/src", "shared", "src"].flatMap((dir) =>
  [...glob.scanSync({ cwd: join(root, dir) })].map((file) => `${dir}/${file}`),
);

function parse(path: string, text = source(path)) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

function containsFallbackLiteral(node: ts.Node): boolean {
  if (ts.isPropertyAssignment(node) || ts.isPropertySignature(node)) {
    const name = node.name;
    if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === "kind") {
      const value = ts.isPropertyAssignment(node)
        ? node.initializer
        : node.type && ts.isLiteralTypeNode(node.type)
          ? node.type.literal
          : undefined;
      if (value && ts.isStringLiteralLike(value) && value.text === "fallback") return true;
    }
  }
  return ts.forEachChild(node, (child) => containsFallbackLiteral(child) || undefined) === true;
}

test("only the release resolver, promotion and legacy backfill access frozen internals", () => {
  expect(files.filter((file) => reader.test(source(file))).sort()).toEqual(allowed);
});

test("only the release resolver declares or constructs a fallback state", () => {
  const literals = files.filter((file) => {
    const text = source(file);
    return text.includes("fallback") && containsFallbackLiteral(parse(file, text));
  });
  expect(literals).toEqual([resolver]);
});

test("the legacy backfill takes its versions directly from the frozen table", () => {
  const file = parse(backfill);
  const usesOutsideBackfill = file.statements.filter(
    (statement) =>
      !ts.isImportDeclaration(statement) &&
      !(ts.isFunctionDeclaration(statement) && statement.name?.text === "backfillCheckpointMaps") &&
      reader.test(statement.getText(file)),
  );
  expect(usesOutsideBackfill.map((statement) => statement.getText(file))).toEqual([]);
  const fill = file.statements.find(
    (statement) =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "backfillCheckpointMaps",
  );
  expect(fill?.getText(file)).toMatch(/of legacyCheckpointMaps\(\)/);
});

test("fallback resolution requires an own recipe key", () => {
  expect(frozenRecipe("constructor")).toBeNull();
  expect(frozenRecipe("__proto__")).toBeNull();
  const file = parse(resolver);
  const guard = file.statements.find(
    (statement) =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === "hasFrozenRecipe",
  );
  expect(guard?.getText(file)).toContain("Object.hasOwn(FROZEN_RECIPE_RELEASES, name)");
});

test("findRecipe exposes only traits", () => {
  const file = parse(registry);
  const find = file.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "findRecipe",
  );
  expect(find && ts.isFunctionDeclaration(find) && find.type?.getText(file)).toBe(
    "RecipeTraits | null",
  );
  for (const traits of RECIPE_TRAITS) {
    const recipe = findRecipe(traits.name);
    expect(recipe).toBe(traits);
    for (const key of ["version", "engine", "checkpoints", "retired"]) {
      expect(recipe).not.toHaveProperty(key);
    }
  }
});
