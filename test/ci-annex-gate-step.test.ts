/**
 * test.yml's git-annex gate step and the dev-deploy wait script, run for real (#2688, #1798).
 *
 *   - The `annex-gate` job's test step is taken out of the parsed workflow and run in bash, as
 *     GitHub runs it, with a stand-in `bun` first on PATH that runs the real bun on small test
 *     files written per case. So the step reads genuine bun output: all passing, one skip, one
 *     todo, one file fewer than its list, and a file that crashes. Only the first may pass.
 *   - `scripts/ci/wait-for-dev-deploy.sh` runs with a stand-in `gh` that answers from files
 *     (through the real jq for `--jq`), over every way the auto-bump run can end. It must exit 0
 *     every time and say which way it went: a notice when it waited or had nothing to wait for,
 *     a warning when it gives up and lets the live jobs run.
 *
 * The environment is built from nothing: PATH, HOME and the step's own variables.
 *
 * CI TIER: process. It spawns bash, bun and jq, and reaches no network.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "..");
const WAIT_SCRIPT = join(ROOT, "scripts/ci/wait-for-dev-deploy.sh");
const SHA = "1111111111111111111111111111111111111111";

type Step = { name?: string; run?: string };
const workflow = parse(readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8")) as {
  jobs: Record<string, { steps?: Step[] }>;
};
const gateStep = (workflow.jobs["annex-gate"]?.steps ?? []).find((s) =>
  s.run?.includes('bun test "${files[@]}"'),
);
if (!gateStep?.run) throw new Error("test.yml's annex-gate has no step that runs bun test");
const GATE_SCRIPT = gateStep.run;
const LISTED = (GATE_SCRIPT.match(/files=\(\n([\s\S]*?)\n\s*\)/)?.[1] ?? "")
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean).length;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ci-annex-gate-step-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function toolPath(bin: string, tools: string[]): string {
  const dirs = tools.map((t) => {
    const p = Bun.which(t);
    if (!p) throw new Error(`${t} is not on PATH`);
    return dirname(p);
  });
  return [bin, ...new Set([...dirs, "/usr/bin", "/bin"])].join(":");
}

interface Result {
  code: number;
  out: string;
}

// --- the gate step ---------------------------------------------------------------------------

const PASS = 'import { test } from "bun:test";\ntest("passes", () => {});\n';

/** Runs the gate step against the test files of one case. */
function runGate(name: string, files: Record<string, string>): Result {
  const caseDir = join(dir, `gate-${name}`);
  const tests = join(caseDir, "tests");
  const bin = join(caseDir, "bin");
  mkdirSync(tests, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const [file, body] of Object.entries(files)) writeFileSync(join(tests, file), body);
  // The stand-in bun: the real bun, run on this case's files instead of the step's list.
  writeFileSync(
    join(bin, "bun"),
    `#!/usr/bin/env bash\ncd "${tests}" && exec "${process.execPath}" test\n`,
  );
  chmodSync(join(bin, "bun"), 0o755);
  const script = join(caseDir, "step.sh");
  writeFileSync(script, GATE_SCRIPT);
  const r = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", script], {
    cwd: caseDir,
    env: {
      PATH: toolPath(bin, ["bash", "sed", "grep", "awk", "tee"]),
      HOME: caseDir,
      RUNNER_TEMP: caseDir,
      GITHUB_STEP_SUMMARY: join(caseDir, "summary.md"),
      GIT_ANNEX_VERSION: "10.20261113",
    },
  });
  return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() };
}

/** One passing test per listed file, with `body` in place of the last one when given. */
function filesWith(last?: string, count = LISTED): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 1; i <= count; i++) files[`f${i}.test.ts`] = PASS;
  if (last !== undefined) files[`f${count}.test.ts`] = last;
  return files;
}

describe("annex-gate's test step on real bun output", () => {
  // Twenty-one since #3062 added test/upload-resume-adopt-uuid.test.ts (annex UUID adoption).
  // Twenty-two since #3321 added test/prepublish-deposit-cli.test.ts (a deposit under prepublish/).
  // Twenty-four since #3322 added test/promotion-cli.test.ts and test/promotion-canary.test.ts.
  test("the list has the twenty-four files the job runs", () => {
    expect(LISTED).toBe(24);
  });

  test("every file ran and every test passed: it passes and says so", () => {
    const r = runGate("all-pass", filesWith());
    expect(r.out).toContain(
      `${LISTED} of ${LISTED} gate tests passed across ${LISTED} files, none skipped`,
    );
    expect(r.code).toBe(0);
  });

  test("one skipped test fails it", () => {
    const r = runGate(
      "one-skip",
      filesWith(`${PASS}test.skip("skipped on this git-annex", () => {});\n`),
    );
    expect(r.out).toContain("1 skipped or todo; every one must run and pass");
    expect(r.code).not.toBe(0);
  });

  test("one todo test fails it", () => {
    const r = runGate("one-todo", filesWith(`${PASS}test.todo("not written yet");\n`));
    expect(r.out).toContain("1 skipped or todo; every one must run and pass");
    expect(r.code).not.toBe(0);
  });

  test("one file fewer than the list fails it", () => {
    const r = runGate("missing-file", filesWith(undefined, LISTED - 1));
    expect(r.out).toContain(`across ${LISTED - 1} of ${LISTED} files`);
    expect(r.code).not.toBe(0);
  });

  test("a file that crashes fails it (bun's own exit status)", () => {
    const r = runGate("crash", filesWith('throw new Error("cannot load");\n'));
    expect(r.out).toContain("cannot load");
    expect(r.out).not.toContain("none skipped");
    expect(r.code).not.toBe(0);
  });
});

// --- the wait script -------------------------------------------------------------------------

interface WaitCase {
  /** `gh run list` output; omitted with `ghFails`. */
  list?: unknown[];
  /** `gh run view` output. */
  view?: unknown;
  /** Every gh call fails, as on an API outage. */
  ghFails?: boolean;
}

function runWait(name: string, c: WaitCase): Result & { calls: string[] } {
  const caseDir = join(dir, `wait-${name}`);
  const bin = join(caseDir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(caseDir, "list.json"), JSON.stringify(c.list ?? []));
  writeFileSync(join(caseDir, "view.json"), JSON.stringify(c.view ?? {}));
  const log = join(caseDir, "gh.log");
  writeFileSync(log, "");
  // The stand-in gh: logs its arguments, answers `run list` and `run view` from files through
  // the real jq (as gh's --jq does), and fails every call when the case says gh is down.
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
set -uo pipefail
printf '%s\\n' "$*" >> "${log}"
${c.ghFails ? 'echo "stand-in gh: HTTP 502" >&2; exit 1' : ""}
sub="$1 $2"; shift 2
filter=""
while [ $# -gt 0 ]; do
  case "$1" in --jq) filter="$2"; shift 2;; *) shift;; esac
done
case "$sub" in
  "run list") file="${join(caseDir, "list.json")}";;
  "run view") file="${join(caseDir, "view.json")}";;
  *) echo "stand-in gh: unexpected call: $sub" >&2; exit 97;;
esac
if [ -n "$filter" ]; then jq -r "$filter" "$file"; else cat "$file"; fi
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const r = Bun.spawnSync(["bash", "--noprofile", "--norc", WAIT_SCRIPT], {
    cwd: caseDir,
    env: {
      PATH: toolPath(bin, ["bash", "jq"]),
      HOME: caseDir,
      GH_TOKEN: "stand-in-token",
      GH_REPO: "nemarOrg/nemar-cli",
      COMMIT_SHA: SHA,
      FIND_LIMIT: "1",
      WAIT_LIMIT: "2",
      POLL: "1",
    },
  });
  return {
    code: r.exitCode ?? -1,
    out: r.stdout.toString() + r.stderr.toString(),
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

const job = (name: string, status: string, conclusion: string | null) => ({
  name,
  status,
  conclusion,
});
const DEPLOY = "deploy / deploy-dev";
const run = (status: string, conclusion: string | null, jobs: unknown[]) => ({
  status,
  conclusion,
  jobs,
});
const FOUND = [{ databaseId: 4242 }];
const OPEN = "the live jobs run without waiting for the dev deploy";

describe("wait-for-dev-deploy.sh fails open and says which way it went", () => {
  test("the run is found by this commit and its deploy succeeded: a notice", () => {
    const r = runWait("deployed", {
      list: FOUND,
      view: run("completed", "success", [
        job("plan", "completed", "success"),
        job(DEPLOY, "completed", "success"),
      ]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`::notice::the dev deploy for ${SHA} finished (run 4242)`);
    expect(r.calls[0]).toContain(`--workflow auto-bump-dev.yml --commit ${SHA}`);
    expect(r.out).not.toContain("::warning::");
  });

  test("a deploy that never finishes: a warning at the wait limit", () => {
    const r = runWait("deploy-in-progress", {
      list: FOUND,
      view: run("in_progress", null, [job(DEPLOY, "in_progress", null)]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `::warning::the dev deploy of run 4242 had not finished after 2s; ${OPEN}`,
    );
    expect(r.calls.filter((c) => c.startsWith("run view")).length).toBeGreaterThan(1);
  });

  test("a skipped deploy: a warning, and the live jobs run", () => {
    const r = runWait("deploy-skipped", {
      list: FOUND,
      view: run("completed", "success", [job(DEPLOY, "completed", "skipped")]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`::warning::the dev deploy of run 4242 ended as 'skipped'; ${OPEN}`);
  });

  test("a failed deploy: a warning, and the live jobs run", () => {
    const r = runWait("deploy-failed", {
      list: FOUND,
      view: run("completed", "failure", [job(DEPLOY, "completed", "failure")]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`::warning::the dev deploy of run 4242 ended as 'failure'; ${OPEN}`);
  });

  test("a cancelled run with no deploy job: a warning, not 'deploys nothing'", () => {
    const r = runWait("run-cancelled", {
      list: FOUND,
      view: run("completed", "cancelled", [job("bump", "completed", "cancelled")]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `::warning::run 4242 ended as 'cancelled' without a finished dev deploy; ${OPEN}`,
    );
    expect(r.out).not.toContain("deploys nothing");
  });

  test("a failed run with no deploy job: a warning, not 'deploys nothing'", () => {
    const r = runWait("run-failed", {
      list: FOUND,
      view: run("completed", "failure", [job("plan", "completed", "failure")]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `::warning::run 4242 ended as 'failure' without a finished dev deploy; ${OPEN}`,
    );
  });

  test("a successful run that deploys nothing: a notice", () => {
    const r = runWait("deploys-nothing", {
      list: FOUND,
      view: run("completed", "success", [
        job("plan", "completed", "success"),
        job("deploy", "completed", "skipped"),
      ]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "::notice::run 4242 finished without a dev deploy (this push deploys nothing)",
    );
    expect(r.out).not.toContain("::warning::");
  });

  test("no run for the commit: a warning after the find limit", () => {
    const r = runWait("no-run", { list: [] });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`::warning::no auto-bump-dev.yml run for ${SHA} within 1s; ${OPEN}`);
  });

  test("gh erroring on every call: warnings, then the fail-open line", () => {
    const r = runWait("gh-down", { ghFails: true });
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning::gh run list failed; trying again");
    expect(r.out).toContain(`::warning::no auto-bump-dev.yml run for ${SHA} within 1s; ${OPEN}`);
  });
});
