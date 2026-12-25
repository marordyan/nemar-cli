/**
 * `scripts/ci/migration-number-check.ts` refuses a migration numbered at or below the base's
 * highest, and any delete, rename or SQL edit of a migration the base already has (#2128).
 *
 * Every case builds a real git repository in a temporary directory, commits a base, changes the
 * working tree, and runs the script as CI does (`bun run ... --base <ref>`), asserting its exit
 * code and output. The last block holds the `lint` job step in `.github/workflows/test.yml`.
 *
 * Real git, real filesystem, no mocks.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  NEVER_APPLIED_MIGRATIONS,
  checkMigrationNumbers,
} from "../scripts/ci/migration-number-check";

const SCRIPT = join(import.meta.dir, "../scripts/ci/migration-number-check.ts");
const MIGRATIONS = "backend/src/db/migrations";

/** An environment built from nothing: no inherited NEMAR_*, AWS_*, GH_TOKEN or git identity. */
function bareEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    NO_COLOR: "1",
  };
}

describe("migration-number-check", () => {
  let repo: string;
  let dir: string;

  function git(...args: string[]): string {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd: repo, env: bareEnv(repo), stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0)
      throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  }

  function write(name: string, text: string): void {
    writeFileSync(join(dir, name), text);
  }

  function run(
    base = "base",
    ...flags: string[]
  ): { code: number; stdout: string; stderr: string } {
    const result = Bun.spawnSync(["bun", "run", SCRIPT, "--base", base, ...flags], {
      cwd: repo,
      env: bareEnv(repo),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: result.exitCode,
      stdout: result.stdout.toString().trim(),
      stderr: result.stderr.toString().trim(),
    };
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "nemar-migration-number-"));
    dir = join(repo, MIGRATIONS);
    mkdirSync(dir, { recursive: true });
    git("init", "-q", "-b", "main");
    write("0001_init.sql", "-- the first table\nCREATE TABLE a (id INTEGER);\n");
    write("0002_more.sql", "CREATE TABLE b (id INTEGER);\n\nCREATE INDEX b_id ON b (id);\n");
    write("0003_last.sql", "-- why\nALTER TABLE a ADD COLUMN name TEXT;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("tag", "base");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  /** Commit `files` on top of `from` as tag `tag`, then put the working tree back on main. */
  function tree(tag: string, from: string, files: Record<string, string>): void {
    git("checkout", "-q", "--detach", from);
    for (const [name, text] of Object.entries(files)) write(name, text);
    git("add", "-A");
    git("commit", "-q", "-m", tag);
    git("tag", tag);
    git("checkout", "-q", "main");
  }

  /** Add `files` to the base itself: a new commit on main, tagged `base`. */
  function extendBase(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) write(name, text);
    git("add", "-A");
    git("commit", "-q", "-m", "base, extended");
    git("tag", "-f", "base");
  }

  test("the base untouched and nothing new passes", () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("migrations: 3 at the base (highest 0003), 0 new (none), all above 0003");
  });

  test("a migration numbered above the highest passes and is listed", () => {
    write("0004_next.sql", "CREATE TABLE c (id INTEGER);\n");
    write("0005_after.sql", "CREATE TABLE d (id INTEGER);\n");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      "migrations: 3 at the base (highest 0003), 2 new (0004_next.sql, 0005_after.sql), all above 0003",
    );
  });

  test("a migration numbered equal to the highest fails", () => {
    write("0003_other_branch.sql", "CREATE TABLE c (id INTEGER);\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      "0003_other_branch.sql is numbered at or below the base's highest, 0003; renumber it above 0003",
    );
  });

  test("a migration numbered below the highest fails", () => {
    write("0002_late.sql", "CREATE TABLE c (id INTEGER);\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      "0002_late.sql is numbered at or below the base's highest, 0003; renumber it above 0003",
    );
  });

  test("a head file without a four-digit prefix is left to the prefix check", () => {
    write("add_column.sql", "SELECT 1;\n");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("1 new (add_column.sql)");
  });

  test("an applied migration deleted fails", () => {
    rmSync(join(dir, "0002_more.sql"));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("applied migration 0002_more.sql was deleted or renamed; restore it");
  });

  test("an applied migration renamed fails on the old name and the new number", () => {
    renameSync(join(dir, "0002_more.sql"), join(dir, "0002_more_tables.sql"));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr.split("\n")).toEqual([
      "applied migration 0002_more.sql was deleted or renamed; restore it",
      "0002_more_tables.sql is numbered at or below the base's highest, 0003; renumber it above 0003",
    ]);
  });

  test("an edit of one SQL token in an applied migration fails", () => {
    const path = join(dir, "0002_more.sql");
    writeFileSync(path, readFileSync(path, "utf8").replace("b (id INTEGER)", "b (id TEXT)"));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      "applied migration 0002_more.sql was edited; an applied migration is never changed, add a new one",
    );
  });

  test("a trailing inline comment added to a SQL line counts as a SQL edit", () => {
    write("0003_last.sql", "-- why\nALTER TABLE a ADD COLUMN name TEXT; -- the name\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("applied migration 0003_last.sql was edited");
  });

  test("a trailing comment with no space before it counts as a SQL edit", () => {
    write("0003_last.sql", "-- why\nALTER TABLE a ADD COLUMN name TEXT;-- note\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      "applied migration 0003_last.sql was edited; an applied migration is never changed, add a new one",
    );
  });

  test("an edit after a -- inside a string literal counts as a SQL edit", () => {
    extendBase({ "0004_seed.sql": "INSERT INTO a (name) VALUES ('a--b');\n" });
    write("0004_seed.sql", "INSERT INTO a (name) VALUES ('a--c');\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("applied migration 0004_seed.sql was edited");
  });

  test("an edit of a SQL line that starts with a single - counts as a SQL edit", () => {
    extendBase({ "0004_seed.sql": "INSERT INTO a (id) VALUES (\n  -1\n);\n" });
    write("0004_seed.sql", "INSERT INTO a (id) VALUES (\n  -2\n);\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("applied migration 0004_seed.sql was edited");
  });

  test("a comment-only edit of an applied migration passes with a notice", () => {
    write(
      "0003_last.sql",
      "-- why, reworded\n  -- and a second comment line\n\nALTER TABLE a ADD COLUMN name TEXT;\n\n",
    );
    const r = run();
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n")).toEqual([
      "comment-only edit of applied 0003_last.sql",
      "migrations: 3 at the base (highest 0003), 0 new (none), all above 0003",
    ]);
  });

  test("an unresolvable base fails with exit 1, never 0", () => {
    write("0004_next.sql", "CREATE TABLE c (id INTEGER);\n");
    const r = run("refs/remotes/origin/migration-base");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toStartWith("cannot read the base refs/remotes/origin/migration-base: fatal:");
  });

  describe("with --base-unapplied (a base that is not dev or main)", () => {
    const NOTICE =
      "base base is not dev or main: its migrations are not applied anywhere, so edits, renames and deletes of them are allowed; numbering is still checked";

    test("an edit of a base migration's SQL passes, and fails without the flag", () => {
      write("0002_more.sql", "CREATE TABLE b (id TEXT);\n");
      expect(run().code).toBe(1);
      const r = run("base", "--base-unapplied");
      expect(r.code).toBe(0);
      expect(r.stdout.split("\n")).toEqual([
        NOTICE,
        "migrations: 3 at the base (highest 0003), 0 new (none), all above 0003",
      ]);
    });

    test("a rename to a higher number passes, and fails without the flag", () => {
      renameSync(join(dir, "0003_last.sql"), join(dir, "0004_last.sql"));
      expect(run().code).toBe(1);
      const r = run("base", "--base-unapplied");
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("1 new (0004_last.sql), all above 0003");
    });

    test("a delete of a base migration passes, and fails without the flag", () => {
      rmSync(join(dir, "0002_more.sql"));
      expect(run().code).toBe(1);
      expect(run("base", "--base-unapplied").code).toBe(0);
    });

    test("a migration numbered below the highest fails even with the flag", () => {
      write("0002_late.sql", "CREATE TABLE c (id INTEGER);\n");
      const r = run("base", "--base-unapplied");
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(
        "0002_late.sql is numbered at or below the base's highest, 0003; renumber it above 0003",
      );
    });

    test("a migration numbered equal to the highest fails even with the flag", () => {
      write("0003_other_branch.sql", "CREATE TABLE c (id INTEGER);\n");
      expect(run("base", "--base-unapplied").code).toBe(1);
    });
  });

  describe("with --known (an epic base and the dev tip)", () => {
    const DEV_FILE = "CREATE TABLE dev_only (id INTEGER);\n";

    beforeEach(() => {
      // dev gained 0004_dev after the epic branched; the epic holds 0004_epic and 0005_epic.
      tree("devtip", "base", { "0004_dev.sql": DEV_FILE });
      extendBase({
        "0004_epic.sql": "CREATE TABLE e1 (id INTEGER);\n",
        "0005_epic.sql": "CREATE TABLE e2 (id INTEGER);\n",
      });
    });

    test("an epic that merges dev with a lower new migration passes", () => {
      write("0004_dev.sql", DEV_FILE);
      expect(run("base", "--base-unapplied").code).toBe(1);
      const r = run("base", "--base-unapplied", "--known", "devtip");
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("0 new (none), all above 0005");
    });

    test("a dev file whose text differs from dev's is new, and fails", () => {
      write("0004_dev.sql", "CREATE TABLE dev_only (id TEXT);\n");
      const r = run("base", "--base-unapplied", "--known", "devtip");
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("0004_dev.sql is numbered at or below the base's highest, 0005");
    });

    test("an epic file numbered at or below the epic's own highest still fails", () => {
      write("0004_dev.sql", DEV_FILE);
      write("0005_other.sql", "CREATE TABLE e3 (id INTEGER);\n");
      const r = run("base", "--base-unapplied", "--known", "devtip");
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(
        "0005_other.sql is numbered at or below the base's highest, 0005; renumber it above 0005",
      );
    });

    test("an unreadable --known ref fails with exit 1", () => {
      const r = run("base", "--known", "no-such-ref");
      expect(r.code).toBe(1);
      expect(r.stderr).toStartWith("cannot read the known ref no-such-ref: fatal:");
    });
  });

  describe("with --tip (the base moved after the merge commit)", () => {
    beforeEach(() => {
      tree("tip", "base", { "0004_dev.sql": "CREATE TABLE dev_only (id INTEGER);\n" });
    });

    test("the tip gained a migration and the head adds nothing: passes", () => {
      const r = run("base", "--tip", "tip");
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(
        "migrations: 3 at the base (highest 0003), 0 new (none), all above 0004",
      );
    });

    test("the tip gained 0004 and the head adds 0004: refused, saying the base moved", () => {
      write("0004_ours.sql", "CREATE TABLE ours (id INTEGER);\n");
      expect(run().code).toBe(0);
      const r = run("base", "--tip", "tip");
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(
        "0004_ours.sql is numbered at or below 0004: the base moved after this run's merge commit; merge the base in and renumber above 0004",
      );
    });

    test("a head number above the tip's highest passes", () => {
      write("0005_ours.sql", "CREATE TABLE ours (id INTEGER);\n");
      const r = run("base", "--tip", "tip");
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("1 new (0005_ours.sql), all above 0004");
    });
  });

  test("a missing --base is a usage error", () => {
    const result = Bun.spawnSync(["bun", "run", SCRIPT], {
      cwd: repo,
      env: bareEnv(repo),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("--base <git ref>");
  });
});

describe("the lint job runs the migration number check", () => {
  type Step = { name?: string; run?: string; env?: Record<string, string>; with?: unknown };
  const workflow = parse(
    readFileSync(join(import.meta.dir, "../.github/workflows/test.yml"), "utf8"),
  ) as { jobs: Record<string, { steps?: Step[] }> };
  const step = (workflow.jobs.lint?.steps ?? []).find(
    (s) => s.name === "Migration numbers above the base",
  );

  test("the lint job has the step, and it runs the script with --base", () => {
    expect(step).toBeDefined();
    expect(step?.run ?? "").toContain("bun run scripts/ci/migration-number-check.ts --base");
  });

  test("every event value reaches the script only through env", () => {
    const run = step?.run ?? "";
    expect(run).not.toContain("${{");
    expect(step?.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      BASE_REF: "${{ github.base_ref }}",
      BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      BEFORE_SHA: "${{ github.event.before }}",
      REF_NAME: "${{ github.ref_name }}",
    });
  });

  /**
   * Runs the step's whole script in bash with `git` and `bun` replaced by PATH shims that print
   * their arguments (stand-ins for external processes), and reads back every command it would run.
   */
  describe("the step's script, run with git and bun shims", () => {
    let shims: string;
    beforeEach(() => {
      shims = mkdtempSync(join(tmpdir(), "nemar-migration-step-"));
      for (const tool of ["git", "bun"]) {
        writeFileSync(join(shims, tool), `#!/bin/sh\necho "${tool} $*"\n`, { mode: 0o755 });
      }
    });
    afterEach(() => {
      rmSync(shims, { recursive: true, force: true });
    });

    function runStep(env: Record<string, string>): { code: number; lines: string[] } {
      const result = Bun.spawnSync(["bash", "-c", step?.run ?? "exit 99"], {
        env: { PATH: `${shims}:${process.env.PATH ?? "/usr/bin:/bin"}`, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: result.exitCode, lines: result.stdout.toString().trim().split("\n") };
    }

    const FETCH = "git fetch --no-tags --depth=1 origin";
    const CHECK =
      "bun run scripts/ci/migration-number-check.ts --base refs/remotes/origin/migration-base";
    const EPIC = "feature/issue-2755-epic-g1a-ci-guards";
    const push = (ref: string, before: string) => ({
      EVENT_NAME: "push",
      BASE_REF: "",
      BASE_SHA: "",
      BEFORE_SHA: before,
      REF_NAME: ref,
    });
    const pr = (base: string) => ({
      EVENT_NAME: "pull_request",
      BASE_REF: base,
      BASE_SHA: "1111111111111111111111111111111111111111",
      BEFORE_SHA: "",
      REF_NAME: "2760/merge",
    });

    test("a push that creates a branch prints the notice and runs nothing", () => {
      expect(runStep(push(EPIC, "0".repeat(40)))).toEqual({
        code: 0,
        lines: ["::notice::new branch: no previous tip to compare"],
      });
    });

    test("a push to dev compares with the previous tip, strictly", () => {
      expect(runStep(push("dev", "abc123"))).toEqual({
        code: 0,
        lines: [`${FETCH} +abc123:refs/remotes/origin/migration-base`, CHECK],
      });
    });

    test("a push to an epic branch also fetches dev, as known, and relaxes edits", () => {
      expect(runStep(push(EPIC, "abc123"))).toEqual({
        code: 0,
        lines: [
          `${FETCH} +abc123:refs/remotes/origin/migration-base`,
          `${FETCH} +refs/heads/dev:refs/remotes/origin/migration-dev`,
          `${CHECK} --base-unapplied --known refs/remotes/origin/migration-dev`,
        ],
      });
    });

    test("a pull request into dev or main compares with base.sha and the tip, strictly", () => {
      for (const base of ["dev", "main"]) {
        expect(runStep(pr(base))).toEqual({
          code: 0,
          lines: [
            `${FETCH} +1111111111111111111111111111111111111111:refs/remotes/origin/migration-base`,
            `${FETCH} +refs/heads/${base}:refs/remotes/origin/migration-tip`,
            `${CHECK} --tip refs/remotes/origin/migration-tip`,
          ],
        });
      }
    });

    test("a pull request into an epic branch also fetches dev, as known, and relaxes edits", () => {
      expect(runStep(pr(EPIC))).toEqual({
        code: 0,
        lines: [
          `${FETCH} +1111111111111111111111111111111111111111:refs/remotes/origin/migration-base`,
          `${FETCH} +refs/heads/${EPIC}:refs/remotes/origin/migration-tip`,
          `${FETCH} +refs/heads/dev:refs/remotes/origin/migration-dev`,
          `${CHECK} --tip refs/remotes/origin/migration-tip --base-unapplied --known refs/remotes/origin/migration-dev`,
        ],
      });
    });
  });
});

describe("migration-number-check: migrations no database applied", () => {
  const name = "0209_auth_expiry_format.sql";
  // The text 0209 had on `main` when the 0.10.79 deploy refused it: the one base text the
  // exemption waives an edit from.
  const brokenSql = readFileSync(
    join(import.meta.dir, "fixtures/never-applied-migrations/0209_auth_expiry_format.broken.sql"),
    "utf8",
  );
  const fixedSql = readFileSync(join(import.meta.dir, "..", MIGRATIONS, name), "utf8");
  const tree = (file: string, text: string) =>
    new Map([
      ["0207_before.sql", "CREATE TABLE b (id INTEGER);\n"],
      [file, text],
    ]);
  const reason = NEVER_APPLIED_MIGRATIONS.get(name)?.reason;

  test("0209 is the one declared entry, pinned to the broken text, with its reason", () => {
    expect([...NEVER_APPLIED_MIGRATIONS.keys()]).toEqual([name]);
    const sha = createHash("sha256").update(brokenSql).digest("hex");
    expect(NEVER_APPLIED_MIGRATIONS.get(name)?.baseSha256).toBe(sha);
    expect(brokenSql).toContain("[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z");
    expect(reason).toContain("0208");
  });

  test("the fix of the broken 0209 passes with a notice naming the reason", () => {
    const r = checkMigrationNumbers(tree(name, brokenSql), tree(name, fixedSql));
    expect(r.problems).toEqual([]);
    expect(r.notices).toEqual([`edit of ${name}, which no database applied: ${reason}`]);
  });

  test("a further edit of the fixed 0209 fails: the exemption is spent", () => {
    const edited = fixedSql.replace("??:??:??*Z", "??:??:??.*Z");
    expect(edited).not.toBe(fixedSql);
    expect(checkMigrationNumbers(tree(name, fixedSql), tree(name, edited)).problems).toEqual([
      `applied migration ${name} was edited; an applied migration is never changed, add a new one`,
    ]);
  });

  test("the same edit of any other applied migration still fails", () => {
    const other = "0208_import_scrub_unchecked_key_set.sql";
    expect(checkMigrationNumbers(tree(other, brokenSql), tree(other, fixedSql)).problems).toEqual([
      `applied migration ${other} was edited; an applied migration is never changed, add a new one`,
    ]);
  });

  test("deleting 0209 still fails", () => {
    const head = tree(name, brokenSql);
    head.delete(name);
    expect(checkMigrationNumbers(tree(name, brokenSql), head).problems).toEqual([
      `applied migration ${name} was deleted or renamed; restore it`,
    ]);
  });
});
