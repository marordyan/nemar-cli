/**
 * A reader of a version folder that runs in its own process while a download is under way:
 * `bun zarr-reader-probe.ts <versionDir> <expected.json> <stopFile>`. `expected.json` maps a
 * path below the version folder to the MD5 of the object the server holds. Until `stopFile`
 * exists the probe keeps listing the folder (outside `.nemar/`) and checks every file it finds
 * at a final path: complete (MD5 as expected) and read-only. Prints
 * `{ checked, seen, violations }` as one JSON line.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [dir, expectedFile, stopFile] = process.argv.slice(2) as [string, string, string];
const expected = JSON.parse(readFileSync(expectedFile, "utf8")) as Record<string, string>;
const violations: string[] = [];
const verified = new Set<string>();
const seen = new Set<string>();
let checked = 0;

const list = (): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
        .filter((f) => !f.startsWith(".nemar/"))
    : [];

function pass(): void {
  for (const file of list()) {
    seen.add(file);
    try {
      const bytes = readFileSync(join(dir, file));
      const mode = statSync(join(dir, file)).mode & 0o777;
      checked++;
      if (expected[file] === undefined) violations.push(`${file}: not an object of the dataset`);
      else if (createHash("md5").update(bytes).digest("hex") !== expected[file])
        violations.push(`${file}: partial or wrong content (${bytes.length} bytes)`);
      else verified.add(file);
      if ((mode & 0o222) !== 0) violations.push(`${file}: writable (${mode.toString(8)})`);
    } catch {
      // gone between the listing and the read, which a final path may not be; the repair of a
      // damaged file removes it
    }
  }
}

while (!existsSync(stopFile)) {
  pass();
  await Bun.sleep(1);
}
pass();
console.log(JSON.stringify({ checked, seen: seen.size, verified: verified.size, violations }));
