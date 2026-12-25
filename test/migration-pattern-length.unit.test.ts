/**
 * D1 refuses a LIKE or GLOB pattern longer than 50 bytes ("LIKE or GLOB pattern too
 * complex", SQLITE_ERROR 7500), while the SQLite the tests run accepts one of any length.
 * 0209_auth_expiry_format.sql first shipped a 77-byte GLOB, passed every suite, and failed
 * the 0.10.79 production deploy at "Apply D1 migrations". This reads every migration as
 * text and holds each literal pattern to D1's limit; the second test feeds it that line.
 *
 * The scanner knows `--` comments and single-quoted literals with `''`; no migration uses a
 * block comment or builds a pattern from a bound value or `||`, and one that does would need
 * the scanner taught first.
 *
 * Real filesystem, no mocks.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS_DIR = join(import.meta.dir, "../backend/src/db/migrations");

/** D1's SQLITE_LIMIT_LIKE_PATTERN_LENGTH, in bytes. */
const D1_PATTERN_LIMIT = 50;

/** How many LIKE or GLOB literals the scanner reads in `sql`, of any length. */
function countPatterns(sql: string): number {
  return overlongPatterns(sql, "", -1).length;
}

/** Each `LIKE '...'` or `GLOB '...'` literal longer than the limit, outside `--` comments. */
function overlongPatterns(sql: string, file: string, limit = D1_PATTERN_LIMIT): string[] {
  // One pass that knows string literals, so a `--` inside one (0109's GLOB '*--*') is text,
  // and a `--` outside one starts a comment that runs to the end of the line.
  const found: string[] = [];
  let code = "";
  let i = 0;
  while (i < sql.length) {
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (sql[i] !== "'") {
      code += sql[i];
      i += 1;
      continue;
    }
    let literal = "";
    i += 1;
    while (i < sql.length) {
      if (sql[i] === "'" && sql[i + 1] === "'") {
        literal += "'";
        i += 2;
      } else if (sql[i] === "'") {
        i += 1;
        break;
      } else {
        literal += sql[i];
        i += 1;
      }
    }
    const keyword = /\b(LIKE|GLOB)\s*$/i.exec(code)?.[1];
    const bytes = Buffer.byteLength(literal, "utf8");
    if (keyword && bytes > limit) {
      found.push(`${file}: ${keyword} pattern of ${bytes} bytes: '${literal}'`);
    }
    code += "''";
  }
  return found;
}

describe("D1 migration LIKE and GLOB patterns", () => {
  test("every literal pattern in backend/src/db/migrations fits D1's 50-byte limit", () => {
    const problems = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .flatMap((f) => overlongPatterns(readFileSync(join(MIGRATIONS_DIR, f), "utf8"), f));
    expect(problems, problems.join("\n")).toEqual([]);
    // Not vacuous: the directory holds migrations whose patterns the scanner reads.
    const seen = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .reduce((n, f) => n + countPatterns(readFileSync(join(MIGRATIONS_DIR, f), "utf8")), 0);
    expect(seen).toBeGreaterThan(100);
  });

  test("the pattern that failed the 0.10.79 deploy is caught, and the same text in a comment is not", () => {
    const failed =
      "UPDATE auth_codes SET expires_at = expires_at\n WHERE expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z';";
    expect(overlongPatterns(failed, "old-0209.sql")).toEqual([
      "old-0209.sql: GLOB pattern of 77 bytes: '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'",
    ]);
    expect(overlongPatterns(`-- ${failed.replace("\n", " ")}`, "comment.sql")).toEqual([]);
  });
});
