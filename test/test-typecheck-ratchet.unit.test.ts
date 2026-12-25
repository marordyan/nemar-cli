/**
 * The test type-check ratchet (#1444).
 *
 * The test trees are not type-checked as a whole: most test files carry unrelated type errors,
 * and `bun-types` and `@cloudflare/workers-types` disagree about globals inside backend/src. So
 * `tsconfig.test.json` (root tests, `bun-types`) and `backend/tsconfig.test.json` (backend tests,
 * both type sets) each list, explicitly, the test files that compile clean, and `bun run
 * typecheck`, which the CI lint job runs, checks them.
 *
 * What these tests enforce: each list is sorted, free of duplicates and of missing files, and
 * inside its own tree; each list is at least as long as a count floor pinned below, so dropping
 * a file means lowering that number in a diff a reviewer sees; each config's compiler options,
 * and the strictness of the base it extends, are pinned exactly, so a `noCheck`, a `strict:
 * false` or a `types` override fails here; and the typecheck script, the lint job and the CI
 * path filter all still run the check.
 *
 * CI TIER: unit-pure. Offline: it reads the configs, package.json and the workflow from disk.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "..");

type Ratchet = {
  config: string;
  /** Directory the config's `files` are relative to. */
  base: string;
  /** Prefix every listed file must have, relative to `base`. */
  tree: string;
  /** The list's length when it was last raised. Raise it when you add files to the list. */
  floor: number;
  /** The config's whole `compilerOptions`, exactly. */
  compilerOptions: Record<string, unknown> | undefined;
  /** The base config it extends, and the `types` that base must load. */
  baseConfig: string;
  baseTypes: string[];
};

const RATCHETS: Ratchet[] = [
  {
    config: "tsconfig.test.json",
    base: "",
    tree: "test/",
    floor: 423,
    compilerOptions: undefined,
    baseConfig: "tsconfig.json",
    baseTypes: ["bun-types"],
  },
  {
    config: "backend/tsconfig.test.json",
    base: "backend",
    tree: "test/",
    floor: 152,
    compilerOptions: { types: ["@cloudflare/workers-types", "bun-types"] },
    baseConfig: "backend/tsconfig.json",
    baseTypes: ["@cloudflare/workers-types"],
  },
];

type TsConfig = {
  extends?: string;
  include?: string[];
  files?: string[];
  compilerOptions?: Record<string, unknown>;
};

const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as T;

describe.each(RATCHETS)("$config", (ratchet) => {
  const config = readJson<TsConfig>(ratchet.config);
  const files = config.files ?? [];

  test("extends its tree's base config and adds no glob", () => {
    expect(config.extends).toBe("./tsconfig.json");
    expect(config.include).toEqual([]);
    const keys = ["extends", "include", "files"];
    if (ratchet.compilerOptions) keys.push("compilerOptions");
    expect(Object.keys(config).sort()).toEqual(keys.sort());
  });

  test("its compiler options are exactly the pinned ones", () => {
    expect(config.compilerOptions).toEqual(ratchet.compilerOptions);
  });

  test("the base it extends is strict, checks, and loads its own types", () => {
    const base = readJson<TsConfig>(ratchet.baseConfig).compilerOptions ?? {};
    expect(base.strict).toBe(true);
    expect(base.noCheck).toBeUndefined();
    expect(base.types).toEqual(ratchet.baseTypes);
    // No strict-family flag switched back off underneath `strict`.
    const loosened = Object.entries(base).filter(
      ([key, value]) =>
        /^(strict|noImplicit|alwaysStrict|useUnknownInCatch)/.test(key) && value === false,
    );
    expect(loosened).toEqual([]);
  });

  test("lists at least as many files as at its last raise", () => {
    expect(files.length).toBeGreaterThanOrEqual(ratchet.floor);
  });

  test("is sorted and has no duplicates", () => {
    expect(files).toEqual([...new Set(files)].sort());
  });

  test("names only existing test files inside its own tree", () => {
    const wrong = files.filter(
      (f) =>
        !f.startsWith(ratchet.tree) ||
        !f.endsWith(".ts") ||
        !existsSync(join(ROOT, ratchet.base, f)),
    );
    expect(wrong).toEqual([]);
  });
});

describe("the ratchet is checked", () => {
  test("bun run typecheck is exactly the whole check, ratchet lists and import check included", () => {
    const script = readJson<{ scripts: Record<string, string> }>("package.json").scripts.typecheck;
    expect(script.split("&&").map((c) => c.trim())).toEqual([
      "tsc --noEmit",
      "tsc --noEmit -p tsconfig.test.json",
      "tsc --noEmit -p backend",
      "tsc --noEmit -p backend/tsconfig.test.json",
      "bun run scripts/ci/test-import-check.ts",
    ]);
  });

  type Step = {
    id?: string;
    run?: string;
    if?: unknown;
    "continue-on-error"?: unknown;
    "working-directory"?: string;
    with?: { filters?: string };
  };
  const workflow = parse(readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8")) as {
    jobs: Record<string, { steps: Step[] }>;
  };

  test("the CI lint job runs bun run typecheck unconditionally, after the backend install", () => {
    const steps = workflow.jobs.lint.steps;
    const typecheck = steps.findIndex((s) => (s.run ?? "").trim() === "bun run typecheck");
    expect(typecheck).toBeGreaterThanOrEqual(0);
    expect(steps[typecheck].if).toBeUndefined();
    expect(steps[typecheck]["continue-on-error"]).toBeUndefined();
    const backendInstall = steps.findIndex(
      (s) => s["working-directory"] === "backend" && (s.run ?? "").trim() === "bun install",
    );
    expect(backendInstall).toBeGreaterThanOrEqual(0);
    expect(backendInstall).toBeLessThan(typecheck);
  });

  test("a change to either list alone starts the lint job", () => {
    const filterStep = workflow.jobs.changes.steps.find((s) => s.id === "filter");
    const filters = parse(filterStep?.with?.filters ?? "") as Record<string, string[]>;
    // `cli` and `backend` are both terms of `unit_pure_due`, which starts `lint`.
    expect(filters.cli).toContain("tsconfig.test.json");
    expect(filters.backend).toContain("backend/**");
  });
});
