/** CI TIER: unit-pure. Scan the source that builds dataset commits. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const sourceFiles = new Bun.Glob("**/*.{ts,tsx,js,jsx,mjs,cjs,sh,py,yml,yaml}");
const marker = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|\*\*\*NO_CI\*\*\*/i;

test("dataset writer source contains no CI skip markers", () => {
  const violations: string[] = [];
  for (const dir of ["backend/src", "scripts", "shared", "src"]) {
    const relativePaths = [...sourceFiles.scanSync({ cwd: join(root, dir), dot: true })].sort();
    expect(relativePaths.length).toBeGreaterThan(0);
    for (const path of relativePaths) {
      const file = join(dir, path);
      const line = readFileSync(join(root, file), "utf8")
        .split("\n")
        .findIndex((text) => marker.test(text));
      if (line !== -1) violations.push(`${file}:${line + 1}`);
    }
  }
  expect(violations).toEqual([]);
});
