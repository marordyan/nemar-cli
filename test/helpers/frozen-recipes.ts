import {
  currentRelease,
  effectiveRecipe,
} from "../../backend/src/services/pipeline-release-resolve";
import { freshDb, realD1 } from "../../backend/test/helpers/d1";
import { RECIPE_TRAITS, checkpointMapAt } from "../../shared/compute-recipes";

async function readFallback() {
  const db = freshDb();
  try {
    const release = await currentRelease({ DB: realD1(db) });
    if (release.kind !== "fallback")
      throw new Error("An empty policy table must select the fallback");
    return release;
  } finally {
    db.close();
  }
}

const fallback = await readFallback();

export const frozenRecipe = (name: string) => effectiveRecipe(name, fallback);

export function requiredFrozenRecipe(name: string) {
  const recipe = frozenRecipe(name);
  if (recipe === null) throw new Error(`No frozen recipe for ${name}`);
  return recipe;
}

export const frozenRecipes = RECIPE_TRAITS.map(({ name }) => requiredFrozenRecipe(name));

export function frozenCheckpointMap(name: unknown, version: unknown) {
  if (typeof name !== "string") return null;
  const recipe = frozenRecipe(name);
  return recipe === null ? null : checkpointMapAt(recipe, version);
}
