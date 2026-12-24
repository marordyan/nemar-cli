/**
 * Guard ensuring every CLI JSON output site routes through `src/lib/json-output.ts` (#2879).
 *
 * CI TIER: unit-pure. Offline static check over `src/`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const SRC_ROOT = join(REPO_ROOT, "src");
const ALLOWED_WRITER = "src/lib/json-output.ts";

const RAW_JSON_OUTPUT_RE = /(?:console\.log|process\.stdout\.write)\s*\(\s*JSON\.stringify\s*\(/g;

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function findRawJsonOutputSites(relPath: string, source: string): string[] {
  const hits: string[] = [];
  for (const match of source.matchAll(RAW_JSON_OUTPUT_RE)) {
    const index = match.index ?? 0;
    const line = source.slice(0, index).split("\n").length;
    hits.push(`${relPath}:${line}`);
  }
  return hits;
}

describe("CLI JSON output sites (#2879)", () => {
  test("every JSON output site under src/ goes through src/lib/json-output.ts", () => {
    const violations: string[] = [];
    for (const file of collectTsFiles(SRC_ROOT)) {
      const rel = relative(REPO_ROOT, file).replaceAll("\\", "/");
      if (rel === ALLOWED_WRITER) continue;
      violations.push(...findRawJsonOutputSites(rel, readFileSync(file, "utf8")));
    }
    expect(violations).toEqual([]);
  });

  test("detector catches single-line and multi-line raw JSON writes with file and line", () => {
    const sample = [
      "const ok = true;",
      "console.log(JSON.stringify({ ok }));",
      "process.stdout.write(",
      "  JSON.stringify({ ok }, null, 2),",
      ");",
    ].join("\n");
    expect(findRawJsonOutputSites("src/commands/sample.ts", sample)).toEqual([
      "src/commands/sample.ts:2",
      "src/commands/sample.ts:3",
    ]);
  });
});
