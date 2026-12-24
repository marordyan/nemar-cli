/**
 * Two zod call sites that are each declared once since the move to zod 4 (issue #1316), and stay so.
 *
 * - Request validation goes through `backend/src/middleware/validator.ts`, which writes the 400 body
 *   out (zod 4 keeps `ZodError.issues` off the enumerable properties, so the body
 *   `@hono/zod-validator` derives would lose them). A route that imports the package directly
 *   answers a bad body without `error.issues`, and the command-line client can no longer name the
 *   field.
 * - A date-time the API reads is `isoDateTime()` from `shared/contract/iso-datetime.ts`, which keeps
 *   zod 3's forms (seconds optional). zod 4's own `.datetime()` requires the seconds, so a direct
 *   call refuses `2026-12-20T10:00Z` again.
 *
 * CI TIER: unit-pure. Offline: it reads source files from disk and runs nothing.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

/** Every `.ts` file under `dir`, as a path relative to the repository root. */
function sourcesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => relative(ROOT, join(ROOT, dir, name)));
}

/** The lines of a file that are code: a line opening a comment is left out. */
function codeLines(path: string): string[] {
  return readFileSync(join(ROOT, path), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line));
}

describe("request validation has one entry point", () => {
  const VALIDATOR = "backend/src/middleware/validator.ts";
  const files = sourcesUnder("backend/src");

  test("the walk finds the routes and the wrapper", () => {
    expect(files).toContain(VALIDATOR);
    expect(files.filter((f) => f.startsWith("backend/src/routes/")).length).toBeGreaterThan(30);
  });

  test("only middleware/validator.ts imports @hono/zod-validator", () => {
    const importers = files.filter((f) =>
      codeLines(f).some((line) => /["'`]@hono\/zod-validator["'`]/.test(line)),
    );
    expect(importers).toEqual([VALIDATOR]);
  });
});

describe("a date-time the API reads is isoDateTime()", () => {
  const HELPER = "shared/contract/iso-datetime.ts";
  const files = ["backend/src", "shared", "src", "scripts"].flatMap(sourcesUnder);

  test("the walk finds the helper", () => {
    expect(files).toContain(HELPER);
  });

  test("no code calls zod's .datetime( directly", () => {
    const callers = files.filter(
      (f) => f !== HELPER && codeLines(f).some((line) => /\.datetime\s*\(/.test(line)),
    );
    expect(callers).toEqual([]);
  });
});
