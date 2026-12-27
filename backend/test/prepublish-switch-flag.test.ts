/**
 * Where the owner's two `prepublish/` switches are set (ADR 0194, #3321, #3323).
 *
 * `PREPUBLISH_CLEANUP_ENABLED` lets the daily job delete the staged copy of a dataset that was published
 * 14 days ago. The owner turned it on on 2026-12-25: it is "1" in production's `[vars]` and nowhere else.
 * `PREPUBLISH_DEPOSITS_ENABLED` stores new deposits under `prepublish/` and is in no table of
 * `backend/wrangler-sccn.toml`. Only the owner changes either, in a reviewed change that edits this test.
 *
 * The test reads the real file and walks every table of the parsed document. It covers the file and
 * nothing else: a Worker secret of the same name also takes effect and does not show in it.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { newDepositLocation } from "../src/services/prepublish";

type VarsBlock = Record<string, unknown>;

const SWITCHES = ["PREPUBLISH_DEPOSITS_ENABLED", "PREPUBLISH_CLEANUP_ENABLED"] as const;
const config = Bun.TOML.parse(
  readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf-8"),
) as { vars?: VarsBlock; env?: Record<string, { vars?: VarsBlock }> };

/** The dotted path of every key called `name`, anywhere in the parsed document. */
function pathsOfName(name: string, node: unknown, path = ""): string[] {
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const here = path === "" ? key : `${path}.${key}`;
    return [...(key === name ? [here] : []), ...pathsOfName(name, value, here)];
  });
}

describe("backend/wrangler-sccn.toml and the prepublish switches", () => {
  test("the vars blocks it checks exist, and the walk sees the name wherever it is", () => {
    expect(config.vars?.ENVIRONMENT).toBe("production");
    expect(config.env?.dev?.vars?.ENVIRONMENT).toBe("development");
    for (const name of SWITCHES) {
      expect(pathsOfName(name, { a: { b: [{ [name]: "1" }] }, [name]: "1" })).toEqual([
        `a.b.0.${name}`,
        name,
      ]);
    }
  });

  test("the deposits switch is set in no table of the file", () => {
    expect(pathsOfName("PREPUBLISH_DEPOSITS_ENABLED", config)).toEqual([]);
  });

  test('the cleanup switch is exactly "1" in production, and set nowhere else', () => {
    expect(pathsOfName("PREPUBLISH_CLEANUP_ENABLED", config)).toEqual([
      "vars.PREPUBLISH_CLEANUP_ENABLED",
    ]);
    expect(config.vars?.PREPUBLISH_CLEANUP_ENABLED).toBe("1");
  });
});

test.each([undefined, "", "0", "true", "yes", "on", "01", "1 ", " 1", "2"])(
  "%p is off: a new deposit is stored at its public root",
  (value) => {
    expect(newDepositLocation({ PREPUBLISH_DEPOSITS_ENABLED: value })).toBe("public");
  },
);

test('exactly "1" is on', () => {
  expect(newDepositLocation({ PREPUBLISH_DEPOSITS_ENABLED: "1" })).toBe("prepublish");
});
