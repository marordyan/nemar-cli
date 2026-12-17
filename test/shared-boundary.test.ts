/**
 * Boundary guard for the host-neutral shared code (ADR 0185 decision 1): nothing
 * under `shared/mcp/` or `shared/zarr/` may import from `backend/` or from a
 * module that exists only in the Worker, because the CLI's local MCP server
 * runs the same files. The tools are exercised against the real Worker host by
 * the `backend/test/mcp-*` suites (and against the real CLI host in phase 2),
 * so this guard reads import specifiers only.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const GUARDED_DIRS = ["shared/mcp", "shared/zarr"];

/** Bare specifiers that only resolve in the Cloudflare Worker runtime or its
 *  framework: shared code must not depend on them. */
const WORKER_ONLY = [
  /^hono(\/|$)/,
  /^@hono\//,
  /^@cloudflare\//,
  /^cloudflare:/,
  /^wrangler(\/|$)/,
  /^miniflare(\/|$)/,
  /^zod4(\/|$)/,
  /^postal-mime(\/|$)/,
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Every module specifier a file imports, re-exports, `import()`s or `require`s. */
function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[^"'`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) for (const m of source.matchAll(re)) specs.push(m[1]);
  return specs;
}

function violationOf(spec: string): string | null {
  if (spec.includes("backend/")) return "imports a path under backend/";
  if (WORKER_ONLY.some((re) => re.test(spec))) return "imports a Worker-only module";
  return null;
}

describe("shared/mcp and shared/zarr stay host-neutral", () => {
  test("the guarded directories contain source files", () => {
    for (const dir of GUARDED_DIRS) expect(sourceFiles(join(ROOT, dir)).length).toBeGreaterThan(0);
  });

  test("no import reaches backend/ or a Worker-only module", () => {
    const violations: string[] = [];
    for (const dir of GUARDED_DIRS) {
      for (const file of sourceFiles(join(ROOT, dir))) {
        for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
          const why = violationOf(spec);
          if (why) violations.push(`${relative(ROOT, file)}: '${spec}' ${why}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("the checker recognises each kind of offending import", () => {
    const source = [
      `import { a } from "../../backend/src/x.js";`,
      `import type { B } from "hono";`,
      `export { c } from "@cloudflare/workers-types";`,
      `const d = await import("zod4");`,
      `import "../../backend/y";`,
      `import { ok } from "../zarr/read.js";`,
    ].join("\n");
    const flagged = importSpecifiers(source).filter((s) => violationOf(s) !== null);
    expect(flagged.sort()).toEqual(
      [
        "../../backend/src/x.js",
        "hono",
        "@cloudflare/workers-types",
        "zod4",
        "../../backend/y",
      ].sort(),
    );
  });
});
