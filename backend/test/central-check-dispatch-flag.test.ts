import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { centralCheckDispatchOn } from "../src/services/central-check-dispatch";

const SWITCH = "CENTRAL_CHECK_DISPATCH";

function switchLocations(value: unknown, path: string[] = []): Array<[string, unknown]> {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const next = [...path, key];
    return key === SWITCH ? [[next.join("."), child]] : switchLocations(child, next);
  });
}

test("only production declares the owner's switch, which is on", () => {
  const config = Bun.TOML.parse(
    readFileSync(new URL("../wrangler-sccn.toml", import.meta.url), "utf8"),
  );
  expect(switchLocations(config)).toEqual([["vars.CENTRAL_CHECK_DISPATCH", "1"]]);
});

test("the config walk finds a planted switch under an environment", () => {
  const config = Bun.TOML.parse('[env.preview.vars]\nCENTRAL_CHECK_DISPATCH = "1"');
  expect(switchLocations(config)).toEqual([["env.preview.vars.CENTRAL_CHECK_DISPATCH", "1"]]);
});

// A placeholder production repository: the switch is always read for one named repository.
const REPO = "nm000201";

test("the Worker enables central checks only for exact string 1", () => {
  expect(centralCheckDispatchOn({ CENTRAL_CHECK_DISPATCH: "1" }, REPO)).toBe(true);
  for (const value of [undefined, "", "0", "true", " 1", "1 "]) {
    expect(centralCheckDispatchOn({ CENTRAL_CHECK_DISPATCH: value }, REPO)).toBe(false);
  }
  expect(centralCheckDispatchOn({ CENTRAL_CHECK_DISPATCH: "1" }, "nm099999")).toBe(false);
});

test("the production sandbox band is central like nm; only dev-owned repositories are skipped", () => {
  const on = { CENTRAL_CHECK_DISPATCH: "1" };
  for (const repo of ["xx000001", "xx000123", "xx089999", "on001442"]) {
    expect(centralCheckDispatchOn(on, repo)).toBe(true);
  }
  for (const repo of ["xx090001", "xx099950", "nm099998"]) {
    expect(centralCheckDispatchOn(on, repo)).toBe(false);
  }
});

test("the switch is never read without a repository", () => {
  // Typechecked through backend/tsconfig.test.json: a call with no repository must not compile,
  // so no caller can read "no repository" as "on".
  // @ts-expect-error the repository is required
  const call = () => centralCheckDispatchOn({ CENTRAL_CHECK_DISPATCH: "1" });
  expect(typeof call).toBe("function");
});
