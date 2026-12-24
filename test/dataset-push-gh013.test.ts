/**
 * CI TIER: process. It spawns the CLI and git against a loopback stand-in.
 *
 * #2115, #3102: a real receiving git hook rejects the push with GitHub's ruleset code.
 * The git executable and the CLI entry point are unchanged.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeScratch, newDatasetRepo, run } from "./helpers/annex-repo";
import { startIsolatedCli } from "./helpers/isolated-cli";

test("push explains GH013 ruleset rejection with dataset update", async () => {
  const scratch = makeScratch("nemar-push-gh013");
  const cli = startIsolatedCli();
  const must = async (args: string[], cwd: string) => {
    const result = await run(args, cwd);
    expect(result.exitCode, result.stderr).toBe(0);
  };
  try {
    const repo = await newDatasetRepo(scratch.root, "dataset");
    const bare = join(scratch.root, "standin-gh013.git");
    mkdirSync(bare);
    await must(["git", "init", "--bare", "-b", "main"], bare);
    const hook = join(bare, "hooks", "pre-receive");
    writeFileSync(hook, '#!/bin/sh\necho "GH013: Repository rule violations found" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    await must(["git", "remote", "add", "origin", bare], repo);
    const proc = Bun.spawn([process.execPath, "run", cli.entry, "dataset", "push", "--no-s3"], {
      cwd: repo,
      env: cli.env(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(1);
    expect(stdout + stderr).toContain("Push rejected: branch protection is enabled");
    expect(stdout + stderr).toContain("nemar dataset update");
    const refs = await run(["git", "show-ref"], bare);
    expect(refs.stdout).toBe("");
  } finally {
    cli.stop();
    scratch.cleanup();
  }
}, 60_000);
