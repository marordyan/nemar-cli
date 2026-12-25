/** CI TIER: unit-pure. Compares CLI arguments with the vendored workflow offline. */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { VALIDATOR_ARGS, buildValidatorArgs } from "../src/lib/bids-validator";
import { extractFilterSurface } from "./helpers/validation-filter";

const vendoredText = readFileSync(
  new URL("./fixtures/validation-filter/run-bids-validation.yml", import.meta.url),
  "utf8",
);
const vendoredFlags = extractFilterSurface(vendoredText).flags;
const dataset = "DATASET";

function expectedFlags(args: readonly string[]): string {
  return ["--json", "--ignoreWarnings", ...args].join(" ");
}

test("vendored validator flags match the pin declaration", () => {
  expect(vendoredFlags).toBe(expectedFlags(VALIDATOR_ARGS));
});

test("CLI validator flags match the vendored workflow", () => {
  const args = buildValidatorArgs(dataset, { json: true, ignoreWarnings: true });
  const datasetIndex = args.indexOf(dataset);
  expect(datasetIndex).toBeGreaterThanOrEqual(0);
  expect(args.slice(datasetIndex + 1).join(" ")).toBe(vendoredFlags);
});

test.each([
  ["split", ["--max-rows", "0"]],
  ["inline", ["--max-rows=0"]],
])("caller overrides the declared row limit with %s syntax", (_syntax, extraArgs) => {
  const args = buildValidatorArgs(dataset, { extraArgs });
  const rowFlags = args.filter((arg) => arg === "--max-rows" || arg.startsWith("--max-rows="));
  expect(rowFlags).toEqual([extraArgs[0]]);
  const flagIndex = args.indexOf(extraArgs[0]);
  expect(args.slice(flagIndex, flagIndex + extraArgs.length)).toEqual(extraArgs);
});

test("parity detects a missing workflow flag or a changed declaration", () => {
  const withoutLimit = vendoredText.replace(" --max-rows -1 >", " >");
  expect(withoutLimit).not.toBe(vendoredText);
  expect(extractFilterSurface(withoutLimit).flags).toBe("--json --ignoreWarnings");
  expect(extractFilterSurface(withoutLimit).flags).not.toBe(expectedFlags(VALIDATOR_ARGS));
  expect(vendoredFlags).not.toBe(expectedFlags(["--max-rows", "1000"]));
});

test("declared arguments are non-empty shell-safe tokens", () => {
  expect(Array.isArray(VALIDATOR_ARGS)).toBe(true);
  expect(VALIDATOR_ARGS.length).toBeGreaterThan(0);
  for (const arg of VALIDATOR_ARGS) {
    expect(typeof arg).toBe("string");
    expect(arg).toMatch(/^[^\s;&|$`<>(){}'"\\]+$/);
  }
});
