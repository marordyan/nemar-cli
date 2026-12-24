/**
 * Drift check between `.github/dataset-workflows/onboard-openneuro.yml` and the copy
 * that actually runs, `nemarDatasets/.github`'s `.github/workflows/onboard-openneuro.yml`
 * (issue #1309, epic #1306).
 *
 * The workflow is authored here, beside the CLI it invokes and the classifier that
 * reads its output, and then DEPLOYED by copying it whole into the other repo. A copy
 * with nothing watching it is a fork with a delay. This is not hypothetical: when the
 * capture change was written the two files were byte-identical, and by the time it was
 * ready they had drifted by exactly one merged PR in the org repo -- the `--yes` on the
 * three login lines. Nothing detected that; a person happened to look.
 *
 * `backend/test/import-capture-workflow.test.ts` constrains what a drift can BREAK, by
 * asserting the properties capture depends on. It cannot detect one, because it only
 * ever reads the local copy. That is this file's job.
 *
 * **Byte-for-byte, not a normalised comparison.** The deploy is `cp`, so any difference
 * at all is a difference in what runs. Normalising whitespace or comments would make
 * the test agree with a file that is not the file.
 * On a pull request, unchanged authoring files skip parity visibly (#3154). Changed files
 * and pushes are checked strictly against the deployed copy.
 *
 * Two modes, deliberately different, copied from `test/account-copy-parity.test.ts`:
 *
 *   `NEMAR_DATASET_WORKFLOW_LIVE` set   that path IS the deployed file. Missing FAILS,
 *                                       naming the path and the variable -- the only
 *                                       way to reach it is a checkout step that broke,
 *                                       and a silent skip hands the check back to
 *                                       nobody.
 *   unset                               look for a sibling checkout. Absent is a
 *                                       VISIBLE skip, not a pass: `describe.skipIf`
 *                                       reports skipped, while an early `return`
 *                                       reports success.
 *
 * `nemarDatasets/.github` is PUBLIC, so CI needs no token for the checkout.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  DECLARED_PATH,
  DEPLOYED_ONBOARD,
  LIVE_ENV_VAR,
  declaredRaw,
  deployedMatch,
  skipUnchangedParity,
} from "./helpers/deployed-dataset-workflows";

const REPO_ROOT = join(import.meta.dir, "..");
const LOCAL_COPY = join(REPO_ROOT, ".github", "dataset-workflows", "onboard-openneuro.yml");

/** The deployed copy: the declared path, else a sibling checkout (see the helper). */
const found = DEPLOYED_ONBOARD;

/**
 * The local copy is checked unconditionally, because it is in this repo and every
 * developer has it. Only the COMPARISON needs the other checkout.
 */
describe("the authoring copy exists and is the file the deploy expects", () => {
  test("it is present, non-trivial, and says where it is deployed", () => {
    expect(existsSync(LOCAL_COPY)).toBe(true);
    const src = readFileSync(LOCAL_COPY, "utf8");
    expect(src.length).toBeGreaterThan(2000);
    // The header names its destination. If that line ever goes, the next person has
    // no way to know this file is a copy of something live.
    expect(src).toContain("Deploy to: nemarDatasets/.github/workflows/onboard-openneuro.yml");
  });
});

describe("the declared live path must exist when it is declared", () => {
  test.skipIf(DECLARED_PATH === null)(`${LIVE_ENV_VAR} names a file that is present`, () => {
    // A broken checkout step must fail loudly rather than skip: a skip here would
    // silently restore the exact hole this file was written to close.
    expect(
      existsSync(DECLARED_PATH ?? ""),
      `${LIVE_ENV_VAR}=${declaredRaw} but that file does not exist; the checkout step did not produce it`,
    ).toBe(true);
  });
});

describe.skipIf(found === null || skipUnchangedParity(LOCAL_COPY))(
  "onboarding workflow parity",
  () => {
    test("the authoring copy matches a non-trivial deployed copy", () => {
      const result = deployedMatch(LOCAL_COPY, found ?? "");
      expect(result.ok, result.ok ? undefined : result.message).toBe(true);
      // Exact parity applies this floor to both the authoring file and the matched file.
      expect(result.ok && result.text.length).toBeGreaterThan(2000);
    });
  },
);

/**
 * The annex key vectors (issue #2125, after #2118).
 *
 * `backend/test/fixtures/annex-key-vectors.json` is the authoring copy of the vectors the Worker's
 * annex key parser (`backend/src/services/manifest.ts`) is held to. The central manifest generator
 * (`scripts/emit_manifest.py` in nemarDatasets/.github) parses the same keys, and its own test reads
 * `scripts/fixtures/annex_key_vectors.json` in that repository. The two parsers must answer the same
 * for every key; until this test, the two files were kept byte-identical by hand.
 *
 * Same two modes as the workflow comparison above, with its own variable:
 *
 *   `NEMAR_ANNEX_KEY_VECTORS_LIVE` set   that path IS the central copy. Missing FAILS, naming the
 *                                        path and the variable: a broken checkout step must not
 *                                        quietly disable the comparison.
 *   unset                                look for a sibling checkout of nemarDatasets/.github.
 *                                        Absent is a VISIBLE skip, not a pass.
 *
 * Byte for byte, for the reason the workflow copies are: the file is copied whole, so a normalized
 * comparison would agree with a file that is not the file. The central copy is read from that
 * repository's `main`, which is what its generator and its test run against.
 */
const VECTORS_ENV_VAR = "NEMAR_ANNEX_KEY_VECTORS_LIVE";
const VECTORS_LOCAL = join(REPO_ROOT, "backend", "test", "fixtures", "annex-key-vectors.json");
const VECTORS_CENTRAL_RELATIVE = join("scripts", "fixtures", "annex_key_vectors.json");

const vectorsDeclaredRaw = process.env[VECTORS_ENV_VAR];
const vectorsDeclared =
  vectorsDeclaredRaw && vectorsDeclaredRaw.trim() !== ""
    ? isAbsolute(vectorsDeclaredRaw)
      ? vectorsDeclaredRaw
      : join(REPO_ROOT, vectorsDeclaredRaw)
    : null;

/** Where a developer's `nemarDatasets/.github` checkout is likely to sit; consulted only when unset. */
const VECTORS_SIBLING_CANDIDATES = [
  join(REPO_ROOT, "..", ".github", VECTORS_CENTRAL_RELATIVE),
  join(REPO_ROOT, "..", "dot-github", VECTORS_CENTRAL_RELATIVE),
  join(REPO_ROOT, "..", "dotgithub", VECTORS_CENTRAL_RELATIVE),
  join(REPO_ROOT, "..", "..", ".github", VECTORS_CENTRAL_RELATIVE),
  join(REPO_ROOT, "..", "..", "dotgithub", VECTORS_CENTRAL_RELATIVE),
];

const vectorsCentral: string | null =
  vectorsDeclared ?? VECTORS_SIBLING_CANDIDATES.find((p) => existsSync(p)) ?? null;

describe("the annex key vectors: the authoring copy", () => {
  test("it is present, non-trivial, and names the central generator it is held to", () => {
    expect(existsSync(VECTORS_LOCAL)).toBe(true);
    const parsed = JSON.parse(readFileSync(VECTORS_LOCAL, "utf8")) as {
      _comment?: string;
      vectors: unknown[];
    };
    expect(parsed.vectors.length).toBeGreaterThan(20);
    expect(parsed._comment ?? "").toContain("emit_manifest.py");
  });
});

describe("the declared central annex key vectors must exist when they are declared", () => {
  test.skipIf(vectorsDeclared === null)(`${VECTORS_ENV_VAR} names a file that is present`, () => {
    expect(
      existsSync(vectorsDeclared ?? ""),
      `${VECTORS_ENV_VAR}=${vectorsDeclaredRaw} but that file does not exist; the checkout step did not produce it`,
    ).toBe(true);
  });
});

describe.skipIf(vectorsCentral === null || skipUnchangedParity(VECTORS_LOCAL))(
  "annex key vector parity",
  () => {
    test("the authoring copy matches a deployed copy with more than 20 vectors", () => {
      const result = deployedMatch(
        VECTORS_LOCAL,
        vectorsCentral ?? "",
        "nemarDatasets/.github main is the reference: copy its scripts/fixtures/annex_key_vectors.json over backend/test/fixtures/annex-key-vectors.json in a PR to dev (or revert the central change). Edit nemar-cli first, then the central repo.",
      );
      expect(result.ok, result.ok ? undefined : result.message).toBe(true);
      // Exact parity guarantees the matched file has the same vector count.
      const { vectors } = JSON.parse(result.ok ? result.text : "") as { vectors: unknown[] };
      expect(vectors.length).toBeGreaterThan(20);
    });
  },
);
