#!/usr/bin/env bun
/**
 * Refuse a D1 migration numbered at or below the base branch's highest, and any change to a
 * migration the base already has (#2128).
 *
 * `wrangler d1 migrations apply` records applied migrations by FILE NAME and applies the rest in
 * string order. A file that arrives late with a number below one already applied therefore runs
 * after it in production but before it in a fresh replay: dev D1 applied 0120-0124 before
 * 0114-0119 that way. Numbers are assigned at the gate, and this check is what holds the gate.
 * Applied migrations are never re-run, so renaming one makes wrangler apply it a second time,
 * deleting one loses it from every fresh replay, and editing one changes a fresh database but not
 * the deployed ones.
 *
 *   bun run scripts/ci/migration-number-check.ts --base <git ref> [--base-unapplied]
 *     [--tip <git ref>] [--known <git ref>]...
 *
 * The base's `.sql` files come from `git ls-tree <base>` and their text from the object store; the
 * head's come from the working tree, so the check sees what is about to be committed or merged.
 * Refused, one line each:
 *
 * 1. a file at the base that is missing at the head (deleted or renamed);
 * 2. a file at the base whose SQL differs at the head. Both versions are compared after dropping
 *    full-line comments (lines whose first non-blank characters are `--`) and blank lines, so a
 *    comment-only edit passes with a notice. Any change inside a SQL line fails, including a
 *    trailing inline comment (`CREATE TABLE t (x); -- note`, with or without the space), a `--`
 *    inside a string literal, and a line that starts with a single `-` (`  -1,`): those lines are
 *    SQL text, not comment lines, and telling the two apart would need a SQL tokenizer. The one
 *    case the line rule gets wrong is a multi-line string literal whose continuation line starts
 *    with `--`: it is treated as a comment, by design, since no migration here has one. The one
 *    exception is {@link NEVER_APPLIED_MIGRATIONS}: an edit away from the exact text it names
 *    passes with a notice;
 * 3. a new file whose four-digit prefix is at or below the base's highest, or at or below the
 *    `--tip` tree's highest (then the message says the base moved). A head file is new when it is
 *    not at the base and its name and exact text are not in the `--tip` tree or a `--known` tree;
 * 4. a base that cannot be read (an unresolvable ref, a failing `git ls-tree`): an unreadable base
 *    is a failure, never a pass.
 *
 * Refusals 1 and 2 protect migrations that some database has applied, which is true of `dev` and
 * `main`. Pass `--base-unapplied` when the base is any other branch (an epic branch, whose
 * migrations no database has applied yet, so a phase may still fix, renumber or drop them): it
 * turns off refusals 1 and 2, prints a notice, and keeps refusal 3. The CI step passes it whenever
 * the base is neither `dev` nor `main`; the default is strict.
 *
 * `--tip` is for a pull request, whose head is a merge commit built from an older base commit:
 * `--base` names that commit (refusals 1 and 2 and the new set are computed against it) and
 * `--tip` the base branch now, so a number the base gained after the merge commit still refuses
 * ours. A file in the tip but not in the head is the base moving, never a delete. `--known`
 * (repeatable) names trees already numbered at the gate: the CI step passes the `dev` tip when
 * the base is an epic branch, so merging `dev` into the epic does not make `dev`'s files new.
 * Refusal 3's threshold for an epic base stays the epic's own highest; its numbers are
 * provisional until the epic-to-`dev` gate.
 *
 * A head file without a four-digit `NNNN_` prefix is not judged here; `scripts/migration-prefixes.ts`
 * reports it. Exits 0 with one summary line when nothing is refused, 1 when anything is, and 2 for
 * bad arguments.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PREFIX } from "../migration-prefixes";

/** The migrations directory, relative to the repository root. */
export const MIGRATIONS_PATH = "backend/src/db/migrations";

/** A migration that no database recorded, pinned to the exact text it had when that was checked. */
export interface NeverAppliedMigration {
  /** SHA-256 (hex) of the base text that no database applied. */
  baseSha256: string;
  /** Why the file qualifies: the deploy that failed and the `d1_migrations` reads. */
  reason: string;
}

/**
 * Migrations on `dev` and `main` that no database ever recorded, by file name: refusal 2 (an
 * edited migration) becomes a notice for these names only, and only while the base still holds
 * the exact text `baseSha256` names. The fix is therefore a one-time transition: once the edited
 * text is on the base, it may have been applied, and any further edit fails as for every other
 * migration. Refusal 1 still holds for these names. An entry is a statement about every D1
 * database, checked against `d1_migrations` before it was added (`.rules/ci_cd.md`, "Migration
 * numbers"), and nothing else qualifies a file.
 */
export const NEVER_APPLIED_MIGRATIONS: ReadonlyMap<string, NeverAppliedMigration> = new Map([
  [
    "0209_auth_expiry_format.sql",
    {
      baseSha256: "371ecbf573355a046ccc00cab6a0514e1d65460a16d6181f7462398523a4d572",
      reason:
        "its 77-byte GLOB failed the 0.10.79 production deploy (D1 refuses a pattern over 50 bytes) " +
        "before anything was applied; production and staging d1_migrations both ended at 0208 " +
        "(read 2026-12-18), so the pattern was fixed in place",
    },
  ],
]);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** What {@link checkMigrationNumbers} found: refusals, notices, and the success line. */
export interface MigrationNumberCheck {
  problems: string[];
  notices: string[];
  summary: string;
}

/** The SQL a migration runs: its lines without full-line `--` comments and blank lines. */
export function migrationSql(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed !== "" && !trimmed.startsWith("--");
    })
    .join("\n");
}

function prefixOf(name: string): string | undefined {
  return PREFIX.exec(name)?.[1];
}

function highestPrefix(migrations: ReadonlyMap<string, string> | undefined): string | undefined {
  let highest: string | undefined;
  for (const name of migrations?.keys() ?? []) {
    const prefix = prefixOf(name);
    if (prefix !== undefined && (highest === undefined || prefix > highest)) highest = prefix;
  }
  return highest;
}

/** What {@link checkMigrationNumbers} compares besides the base and the head. */
export interface MigrationNumberOptions {
  /** False when no database has applied the base's migrations: refusals 1 and 2 are off. */
  baseApplied?: boolean;
  /**
   * Trees whose migrations are already numbered at the gate (the `dev` tip, for an epic base). A
   * head file whose name and exact text are in one of them is not new, so merging `dev` into an
   * epic does not make `dev`'s files look like the epic's own.
   */
  known?: readonly ReadonlyMap<string, string>[];
  /**
   * The base branch's tip when the head was built from an older base commit (a pull request's
   * merge commit). Its highest also bounds the new files, and its files count as known; a file in
   * the tip but not in the head is the base moving, never a delete.
   */
  tip?: ReadonlyMap<string, string>;
}

/**
 * Compare the base's migrations with the head's, each a map from file name to file text.
 * Pure: the CLI below reads every tree and prints what this returns.
 */
export function checkMigrationNumbers(
  base: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, string>,
  { baseApplied = true, known = [], tip }: MigrationNumberOptions = {},
): MigrationNumberCheck {
  const problems: string[] = [];
  const notices: string[] = [];

  // Refusals 1 and 2 hold only where the base's migrations are applied somewhere.
  for (const name of baseApplied ? [...base.keys()].sort() : []) {
    const headText = head.get(name);
    if (headText === undefined) {
      problems.push(`applied migration ${name} was deleted or renamed; restore it`);
      continue;
    }
    const baseText = base.get(name) as string;
    if (headText === baseText) continue;
    if (migrationSql(headText) === migrationSql(baseText)) {
      notices.push(`comment-only edit of applied ${name}`);
    } else if (NEVER_APPLIED_MIGRATIONS.get(name)?.baseSha256 === sha256(baseText)) {
      notices.push(
        `edit of ${name}, which no database applied: ${NEVER_APPLIED_MIGRATIONS.get(name)?.reason}`,
      );
    } else {
      problems.push(
        `applied migration ${name} was edited; an applied migration is never changed, add a new one`,
      );
    }
  }

  const numbered = tip === undefined ? known : [...known, tip];
  const added = [...head.keys()]
    .filter((name) => !base.has(name))
    .filter((name) => !numbered.some((tree) => tree.get(name) === head.get(name)))
    .sort();

  const baseHighest = highestPrefix(base);
  const tipHighest = highestPrefix(tip);
  for (const name of added) {
    const prefix = prefixOf(name);
    if (prefix === undefined) continue;
    if (baseHighest !== undefined && prefix <= baseHighest) {
      problems.push(
        `${name} is numbered at or below the base's highest, ${baseHighest}; renumber it above ${baseHighest}`,
      );
    } else if (tipHighest !== undefined && prefix <= tipHighest) {
      problems.push(
        `${name} is numbered at or below ${tipHighest}: the base moved after this run's merge commit; merge the base in and renumber above ${tipHighest}`,
      );
    }
  }

  const floor =
    [baseHighest, tipHighest]
      .filter((h) => h !== undefined)
      .sort()
      .at(-1) ?? "none";
  const summary =
    `migrations: ${base.size} at the base (highest ${baseHighest ?? "none"}), ` +
    `${added.length} new (${added.length > 0 ? added.join(", ") : "none"}), all above ${floor}`;
  return { problems, notices, summary };
}

/** Thrown when the base cannot be read; its message is the line to print. */
export class UnreadableBase extends Error {}

function git(root: string, args: string[], stdin?: Uint8Array): Uint8Array {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const message = new TextDecoder().decode(result.stderr).trim() || `exit ${result.exitCode}`;
    throw new Error(message);
  }
  return result.stdout;
}

/** The migrations in the tree at `ref`, name to text, read from the git object store. */
export function readBaseMigrations(
  root: string,
  ref: string,
  what = "the base",
): Map<string, string> {
  const entries: { name: string; sha: string }[] = [];
  try {
    const commit = new TextDecoder()
      .decode(git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]))
      .trim();
    const listing = new TextDecoder().decode(
      git(root, ["ls-tree", "-z", commit, "--", `${MIGRATIONS_PATH}/`]),
    );
    for (const entry of listing.split("\0")) {
      if (entry === "") continue;
      // `<mode> SP <type> SP <object> TAB <path>`
      const tab = entry.indexOf("\t");
      const [, type, sha] = entry.slice(0, tab).split(" ");
      const path = entry.slice(tab + 1);
      const name = path.slice(MIGRATIONS_PATH.length + 1);
      if (type === "blob" && name.endsWith(".sql")) entries.push({ name, sha });
    }
  } catch (err) {
    throw new UnreadableBase(
      `cannot read ${what} ${ref}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const migrations = new Map<string, string>();
  if (entries.length === 0) return migrations;
  // One `git cat-file --batch` for every blob: `<sha> blob <size>\n<bytes>\n` per object.
  let out: Uint8Array;
  try {
    out = git(
      root,
      ["cat-file", "--batch"],
      Buffer.from(entries.map((e) => `${e.sha}\n`).join("")),
    );
  } catch (err) {
    throw new UnreadableBase(
      `cannot read ${what} ${ref}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const decoder = new TextDecoder();
  let at = 0;
  for (const { name, sha } of entries) {
    const eol = out.indexOf(10, at);
    const header = decoder.decode(out.subarray(at, eol)).split(" ");
    if (header[0] !== sha || header[1] !== "blob") {
      throw new UnreadableBase(
        `cannot read ${what} ${ref}: git cat-file returned ${header.join(" ")}`,
      );
    }
    const size = Number(header[2]);
    migrations.set(name, decoder.decode(out.subarray(eol + 1, eol + 1 + size)));
    at = eol + 1 + size + 1;
  }
  return migrations;
}

/** The head's migrations, name to text, read from the working tree. */
export function readHeadMigrations(root: string): Map<string, string> {
  const dir = join(root, MIGRATIONS_PATH);
  const migrations = new Map<string, string>();
  if (!existsSync(dir)) return migrations;
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".sql")) migrations.set(name, readFileSync(join(dir, name), "utf8"));
  }
  return migrations;
}

const USAGE =
  "usage: bun run scripts/ci/migration-number-check.ts --base <git ref> [--base-unapplied] [--tip <git ref>] [--known <git ref>]...";

function main(argv: string[]): number {
  let ref: string | undefined;
  let tipRef: string | undefined;
  const knownRefs: string[] = [];
  let baseApplied = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base-unapplied") {
      baseApplied = false;
      continue;
    }
    const value = argv[i + 1];
    if (
      !["--base", "--tip", "--known"].includes(arg) ||
      value === undefined ||
      value === "" ||
      value.startsWith("--")
    ) {
      console.error(USAGE);
      return 2;
    }
    i++;
    if (arg === "--base") ref = value;
    else if (arg === "--tip") tipRef = value;
    else knownRefs.push(value);
  }
  if (ref === undefined) {
    console.error(USAGE);
    return 2;
  }

  let root: string;
  try {
    root = new TextDecoder().decode(git(process.cwd(), ["rev-parse", "--show-toplevel"])).trim();
  } catch (err) {
    console.error(`not in a git repository: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let base: Map<string, string>;
  let tip: Map<string, string> | undefined;
  let known: Map<string, string>[];
  try {
    base = readBaseMigrations(root, ref);
    tip = tipRef === undefined ? undefined : readBaseMigrations(root, tipRef, "the base tip");
    known = knownRefs.map((k) => readBaseMigrations(root, k, "the known ref"));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (!baseApplied) {
    console.log(
      `base ${ref} is not dev or main: its migrations are not applied anywhere, so edits, renames and deletes of them are allowed; numbering is still checked`,
    );
  }
  const result = checkMigrationNumbers(base, readHeadMigrations(root), { baseApplied, known, tip });
  for (const notice of result.notices) console.log(notice);
  if (result.problems.length > 0) {
    for (const problem of result.problems) console.error(problem);
    return 1;
  }
  console.log(result.summary);
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
