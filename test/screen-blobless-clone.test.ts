import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderLocalScreen, screenLocalDataset } from "../src/lib/dataset-screen.ts";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

describe("screen --committed in blobless partial clone", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const config of ["promisor", "extension", "neither", "complete"] as const) {
    test(`history remedy follows actual clone configuration: ${config}`, async () => {
      const base = mkdtempSync(join(tmpdir(), "nemar-2881-"));
      dirs.push(base);

      const originDir = join(base, "origin.git");
      const seedDir = join(base, "seed");
      const cloneDir = join(base, "clone");

      runGit(base, ["init", "--bare", originDir]);
      runGit(originDir, ["config", "uploadpack.allowFilter", "true"]);
      runGit(originDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);

      runGit(base, ["clone", originDir, seedDir]);
      runGit(seedDir, ["config", "user.email", "test@example.com"]);
      runGit(seedDir, ["config", "user.name", "Test User"]);

      writeFileSync(join(seedDir, "README"), "v1\n");
      symlinkSync(
        ".git/annex/objects/old/old/SHA256E-s10--old.edf/SHA256E-s10--old.edf",
        join(seedDir, "old.edf"),
      );
      runGit(seedDir, ["add", "-A"]);
      runGit(seedDir, ["commit", "-m", "v1"]);
      unlinkSync(join(seedDir, "old.edf"));
      writeFileSync(join(seedDir, "README"), "v2\n");
      runGit(seedDir, ["add", "-A"]);
      runGit(seedDir, ["commit", "-m", "v2"]);
      runGit(seedDir, ["push", "origin", "HEAD"]);

      runGit(base, ["clone", "--filter=blob:none", `file://${originDir}`, cloneDir]);

      // Prove the server honored filtering; a flag alone is not a partial-clone fixture.
      const missing = runGit(cloneDir, ["rev-list", "--objects", "--all", "--missing=print"]);
      expect(missing).toMatch(/^\?[0-9a-f]{40}$/m);
      if (config === "complete") {
        runGit(cloneDir, ["fetch", "--refetch", "--no-filter", "origin"]);
        expect(runGit(cloneDir, ["rev-list", "--objects", "--all", "--missing=print"])).not.toMatch(
          /^\?/m,
        );
      }
      if (config === "extension" || config === "neither") {
        runGit(cloneDir, ["config", "remote.origin.promisor", "false"]);
      }
      if (config === "extension") runGit(cloneDir, ["config", "extensions.partialClone", "origin"]);
      // Older Git versions ignore GIT_NO_LAZY_FETCH. Keep the missing objects absent without
      // substituting git or its output: the real promisor remote is simply offline.
      runGit(cloneDir, ["remote", "set-url", "origin", join(base, "offline.git")]);
      const result = await screenLocalDataset(cloneDir, { committed: true });
      const rendered = renderLocalScreen(result);
      const text = [...rendered.head, ...rendered.body].join("\n");
      expect(result.report.scan?.incomplete_reasons.includes("history-unread")).toBe(
        config !== "complete",
      );
      expect(text.includes("git fetch --refetch --no-filter <remote>")).toBe(
        config === "promisor" || config === "extension",
      );
      expect(result.partialClone).toBe(config !== "neither");
    }, 15000);
  }
});
