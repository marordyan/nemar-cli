/**
 * The annex filter in scripts/validator/compare-gating.sh is a copy of the one in the central
 * validation workflow (nemarDatasets/.github, validate-dataset.yml), and nothing used to check
 * the copy (#1866). Three checks now do.
 *
 * This file checks the script against test/fixtures/validation-filter/validate-dataset.yml, a
 * vendored copy of the deployed workflow. The text must
 * match line for line: the flags the validator runs with, the pointer-collection step, and the
 * classification jq. validation-filter-drift.integration.test.ts checks that the vendored copy
 * still matches the deployed workflow, and validation-filter-behavior.integration.test.ts runs
 * the script over a dataset. When the central filter changes, update the vendored copy and the
 * two functions in the script together.
 *
 * CI TIER: unit-pure. Offline: it reads the script and the vendored workflow from disk.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FilterSurface,
  extractFilterSurface,
  scriptDifferences,
  surfaceDifferences,
} from "./helpers/validation-filter";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/validator/compare-gating.sh");
const VENDORED = join(ROOT, "test/fixtures/validation-filter/validate-dataset.yml");

const scriptText = readFileSync(SCRIPT, "utf-8");
const vendoredText = readFileSync(VENDORED, "utf-8");
const surface = extractFilterSurface(vendoredText);

describe("the vendored central workflow", () => {
  test("yields a gate with all three parts, so an empty comparison cannot pass", () => {
    expect(surface.flags).toContain("--ignoreWarnings");
    expect(surface.collect.some((line) => line.includes("-printf"))).toBe(true);
    expect(surface.collect.some((line) => line.includes("-size -1024c"))).toBe(true);
    expect(surface.classify.length).toBeGreaterThan(30);
    expect(surface.classify.some((line) => line.startsWith("ANNEX_CONTENT_READ_CODES="))).toBe(
      true,
    );
    expect(surface.classify.some((line) => line.startsWith("ANNEX_PATH_ONLY_CODES="))).toBe(true);
    expect(surface.classify.at(-1)).toContain("errors-classified.json");
  });
});

describe("compare-gating.sh carries the central filter", () => {
  test("the validator flags, the pointer collection and the classification match line for line", () => {
    expect(scriptDifferences(scriptText, surface)).toEqual([]);
  });

  // The guard has to see each kind of change, or a green run says nothing. Each case changes the
  // vendored copy the way a central edit would and expects the script to be reported as stale.
  describe("a change to the central filter is reported", () => {
    const changed = (from: string, to: string): FilterSurface => {
      expect(vendoredText).toContain(from);
      return extractFilterSurface(vendoredText.replace(from, to));
    };

    test("in the find expression", () => {
      const next = changed("-size -1024c", "-size -2048c");
      expect(scriptDifferences(scriptText, next).join("\n")).toContain("pointer collection step");
    });

    test("in a code list", () => {
      const next = changed('"TSV_EQUAL_ROWS",', "");
      expect(scriptDifferences(scriptText, next).join("\n")).toContain("classification");
    });

    test("in the jq program", () => {
      const next = changed(
        'elif $c == "FILE_READ" then "skipped"',
        'elif $c == "FILE_READ" then "annex_real"',
      );
      expect(scriptDifferences(scriptText, next).join("\n")).toContain("classification");
    });

    test("in the validator flags", () => {
      const next = changed("--json --ignoreWarnings --max-rows -1", "--json --max-rows -1");
      expect(scriptDifferences(scriptText, next).join("\n")).toContain("validator flags");
    });

    test("when a step is removed, or the classification is restructured, the comparison throws", () => {
      expect(() =>
        extractFilterSurface(
          vendoredText.replace(
            "- name: Collect git-annex pointer files",
            "- name: Collect pointers",
          ),
        ),
      ).toThrow(/no step "Collect git-annex pointer files"/);
      expect(() =>
        extractFilterSurface(
          vendoredText.replace(
            "for f in annex-files annex-unresolved; do",
            "for f in annex-files; do",
          ),
        ),
      ).toThrow(/no longer holds the classification/);
    });
  });

  test("two copies of the workflow that differ only outside the gate are the same gate", () => {
    const other = extractFilterSurface(
      vendoredText.replace("timeout-minutes: 120", "timeout-minutes: 90"),
    );
    expect(surfaceDifferences(other, surface)).toEqual([]);
  });
});
