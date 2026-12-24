/**
 * The merge tag sweep's owner switch, `PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED`, appears in no table of
 * `backend/wrangler-sccn.toml` (the ADR "A Version-bump merge tags only a dataset that has been
 * published, and an early tag is removed by an audited admin route", amendment of 2026-12-18). With it
 * exactly "1" the sweep dispatches `run-pr-merge`, and every dispatch mints a version DOI that cannot be
 * withdrawn, so only the owner sets it, in a reviewed pull request that edits this test.
 *
 * The test reads the real file, parses it with Bun's TOML parser and walks every table, arrays of tables
 * included, so a name misplaced under another table fails too. It covers the file and nothing else: a
 * Worker secret of the same name also takes effect and does not show in the file, so a green run here is
 * not proof that the switch is off in an environment; the sweep's summary line, when it prints, carries
 * `dispatch_enabled=` with what the Worker reads, and each `pr_merge_untagged` audit row records it.
 *
 * CI TIER: unit-pure. Reads and parses the checked-in Worker configuration.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const SWITCH = "PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED";
const config = Bun.TOML.parse(
  readFileSync(new URL("../wrangler-sccn.toml", import.meta.url), "utf8"),
);

/** Walk normal tables and arrays of tables so a misplaced switch fails too. */
function switchPaths(node: unknown, prefix: string[] = []): string[] {
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const path = [...prefix, key];
    return key === SWITCH ? [path.join(".")] : switchPaths(value, path);
  });
}

test("the switch guard traverses vars, nested tables and arrays of tables", () => {
  expect(
    switchPaths({
      vars: { [SWITCH]: "1" },
      env: { dev: { vars: { [SWITCH]: "0" } } },
      queues: { producers: [{ [SWITCH]: "1" }] },
    }),
  ).toEqual([`vars.${SWITCH}`, `env.dev.vars.${SWITCH}`, `queues.producers.0.${SWITCH}`]);
});

test("the owner switch appears in no table of wrangler-sccn.toml", () => {
  expect(switchPaths(config)).toEqual([]);
});
