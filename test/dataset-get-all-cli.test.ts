/**
 * CI TIER: process. Spawns the real CLI through `startIsolatedCli` against a loopback
 * stand-in, so it belongs to the process-tier job (no git-annex) and carries no row in
 * test/unit-pure-timings.json. The git-annex behaviour of `--all` is in the unit-pure
 * test/dataset-get-all.test.ts; this file covers only the two refusals, which read the
 * arguments alone and run before any git, git-annex, dataset lookup or credential work.
 *
 * Each case asserts exit 1, the message on stderr, empty stdout, and that no request
 * besides the start-up `GET /notices` (which the stand-in does not record) reached the
 * backend: the refusal happens before the dataset lookup, so nothing should.
 */

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startIsolatedCli } from "./helpers/isolated-cli";

setDefaultTimeout(60_000);

const cli = startIsolatedCli();
const dir = mkdtempSync(join(tmpdir(), "nemar-get-all-"));
afterAll(() => {
  cli.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => cli.reset());

async function runInThrowawayDir(args: string[]) {
  const proc = Bun.spawn(["bun", "run", cli.entry, ...args], {
    env: cli.env(),
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("dataset get --all refusals", () => {
  test("refuses --all with explicit file paths, before reaching the backend", async () => {
    const r = await runInThrowawayDir(["dataset", "get", "--all", "sub-01/"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("--all cannot be combined with specific file paths");
    expect(r.stdout).toBe("");
    expect(cli.requests).toEqual([]);
  });

  test("refuses --all with --no-verify, before reaching the backend", async () => {
    const r = await runInThrowawayDir(["dataset", "get", "--all", "--no-verify"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("--all cannot be combined with --no-verify");
    expect(r.stdout).toBe("");
    expect(cli.requests).toEqual([]);
  });
});
