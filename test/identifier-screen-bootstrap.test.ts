/** CI TIER: process. Launches the scanner in an isolated checkout. */
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("the identifier scanner starts without an installed dependency tree", () => {
  const repo = resolve(import.meta.dir, "..");
  const checkout = mkdtempSync(join(tmpdir(), "identifier-screen-bootstrap-"));
  try {
    for (const dir of ["scripts", "shared"]) {
      cpSync(join(repo, dir), join(checkout, dir), { recursive: true });
    }
    const result = Bun.spawnSync({
      cmd: [process.execPath, "run", "--no-install", "scripts/identifier-screen-ci.ts"],
      cwd: checkout,
      env: { HOME: checkout, PATH: process.env.PATH ?? "" },
      stdin: "ignore",
    });
    expect(result.stderr.toString().trim()).toBe(
      "identifier-screen: bad configuration (dataset-id)",
    );
    expect(result.exitCode).toBe(2);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
