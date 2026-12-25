/**
 * CI TIER: unit-pure. Drives `getDatasetData({ all: true })` against a local bare
 * remote; it needs git-annex but spawns no CLI, so it is gated by `gitAnnexGate`
 * and lives in the unit-pure shard (with a row in test/unit-pure-timings.json).
 * The `--all` refusals, which spawn the CLI, are in test/dataset-get-all-cli.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countPendingDownload, getDatasetData } from "../src/lib/git-annex/transfer.ts";
import { gitAnnexGate } from "./helpers/git-annex-gate.ts";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

const HAVE = gitAnnexGate("dataset get --all");

describe("dataset get --all (git-annex)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) {
        try {
          execFileSync("chmod", ["-R", "u+w", dir]);
        } catch {
          // ignore
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test.skipIf(!HAVE)(
    "fetches historical annexed keys even when HEAD files are already present",
    async () => {
      const base = mkdtempSync(join(tmpdir(), "nemar-get-all-"));
      dirs.push(base);

      const remoteDir = join(base, "remote.git");
      const workDir = join(base, "work");

      runGit(base, ["init", "--bare", remoteDir]);
      runGit(remoteDir, ["annex", "init", "remote"]);

      runGit(base, ["clone", remoteDir, workDir]);
      runGit(workDir, ["config", "user.email", "test@example.com"]);
      runGit(workDir, ["config", "user.name", "Test User"]);
      runGit(workDir, ["annex", "init", "work"]);

      const relPath = "data.bin";
      const filePath = join(workDir, relPath);

      // Commit 1: v1 annexed content
      writeFileSync(filePath, "version-1-historical-content-1234567890");
      runGit(workDir, ["annex", "add", relPath]);
      runGit(workDir, ["commit", "-m", "add v1"]);
      const v1Key = runGit(workDir, ["annex", "lookupkey", relPath]);
      runGit(workDir, ["annex", "copy", "--to", "origin", relPath]);

      // Commit 2: replace with v2 annexed content
      runGit(workDir, ["annex", "unlock", relPath]);
      writeFileSync(filePath, "version-2-current-content-abcdefghij");
      runGit(workDir, ["annex", "add", relPath]);
      runGit(workDir, ["commit", "-m", "replace with v2"]);
      runGit(workDir, ["annex", "copy", "--to", "origin", relPath]);
      runGit(workDir, ["annex", "sync", "--no-pull"]);

      // Drop v1 locally so HEAD (v2) is present, but historical v1 is absent
      runGit(workDir, ["annex", "drop", "--key", v1Key]);
      const beforePresent = runGit(workDir, ["annex", "whereis", "--key", v1Key]);
      expect(beforePresent).not.toContain("[here]");

      // HEAD-scoped pre-count sees 0 pending files
      const pending = await countPendingDownload(workDir);
      expect(pending?.fileCount).toBe(0);

      // getDatasetData with all: true fetches v1 back
      const res = await getDatasetData(workDir, { all: true });
      expect(res.success).toBe(true);
      expect(res.filesDownloaded).toBeGreaterThanOrEqual(1);

      const afterPresent = runGit(workDir, ["annex", "whereis", "--key", v1Key]);
      expect(afterPresent).toContain("[here]");
    },
    15000,
  );
});
