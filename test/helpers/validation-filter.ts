/**
 * The annex filter of the central validation workflow, as text a test can compare.
 *
 * `nemarDatasets/.github`'s validate-dataset.yml decides which validator errors count: it lists
 * the git-annex pointers, then classifies each error by whether the validator could read the
 * annexed file it came from. scripts/validator/compare-gating.sh applies the same gate to two
 * validator releases, so it carries a copy of that text. These helpers pull the three parts that
 * make up the gate out of the workflow, and say where a second copy differs from them.
 *
 * What is compared, and what is not. The flags the validator runs with, the "Collect git-annex
 * pointer files" step, and the classification in "Check validation result" (from the loop that
 * turns the pointer lists into JSON to the jq that writes errors-classified.json). Whole-line
 * comments and blank lines are ignored, and so is indentation, because the copy sits inside shell
 * functions. Anything else in the workflow (timeouts, the check-run plumbing) is not the gate.
 */

import { parse } from "yaml";

/** The deployed workflow on main. The repository is public, so no token is needed. */
export const CENTRAL_WORKFLOW_URL =
  "https://raw.githubusercontent.com/nemarDatasets/.github/main/.github/workflows/validate-dataset.yml";

const STEP_VALIDATOR = "Run BIDS validator";
const STEP_COLLECT = "Collect git-annex pointer files";
const STEP_CHECK = "Check validation result";

/** The first and last line of the classification inside the check step, after normalizing. */
const CLASSIFY_FIRST = "for f in annex-files annex-unresolved; do";
const CLASSIFY_LAST_PREFIX = "' .nemar/validation.json";

export interface FilterSurface {
  /** The arguments after the dataset path on the validator's command line. */
  flags: string;
  /** The pointer-collection step, normalized. */
  collect: string[];
  /** The classification, normalized. */
  classify: string[];
}

/** Lines with indentation removed, without blank lines and whole-line comments. */
export function normalizeLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function stepRun(workflow: unknown, name: string): string {
  const steps = (
    workflow as { jobs?: { validate?: { steps?: { name?: string; run?: string }[] } } }
  )?.jobs?.validate?.steps;
  const run = steps?.find((step) => step.name === name)?.run;
  if (typeof run !== "string" || run.trim() === "") {
    throw new Error(
      `the validation workflow has no step "${name}" with a run script; its shape changed, so the gate cannot be compared until this helper follows it`,
    );
  }
  return run;
}

/** The three parts of the gate, from the text of validate-dataset.yml. Throws when one is not found. */
export function extractFilterSurface(workflowText: string): FilterSurface {
  const workflow = parse(workflowText);

  const validatorRun = stepRun(workflow, STEP_VALIDATOR);
  const invocation = validatorRun.match(
    /^\s*"jsr:@bids\/validator@\$\{VALIDATOR_VERSION\}" \. (.+?) >/m,
  );
  if (!invocation) {
    throw new Error(
      `step "${STEP_VALIDATOR}" no longer has the line '"jsr:@bids/validator@\${VALIDATOR_VERSION}" . <flags> > ...'`,
    );
  }

  const collect = normalizeLines(stepRun(workflow, STEP_COLLECT));

  const check = normalizeLines(stepRun(workflow, STEP_CHECK));
  const first = check.indexOf(CLASSIFY_FIRST);
  const last = check.findIndex(
    (line, index) => index > first && line.startsWith(CLASSIFY_LAST_PREFIX),
  );
  if (first < 0 || last < 0) {
    throw new Error(
      `step "${STEP_CHECK}" no longer holds the classification from "${CLASSIFY_FIRST}" to a line starting "${CLASSIFY_LAST_PREFIX}"`,
    );
  }

  return { flags: invocation[1].trim(), collect, classify: check.slice(first, last + 1) };
}

/** Where a block of lines first fails to appear, whole and in order, in a longer list. Null when it does. */
function missingBlock(hay: string[], block: string[], label: string): string | null {
  let best = { start: -1, matched: 0 };
  for (let start = 0; start < hay.length; start++) {
    let matched = 0;
    while (matched < block.length && hay[start + matched] === block[matched]) matched++;
    if (matched === block.length) return null;
    if (matched > best.matched) best = { start, matched };
  }
  const expected = block[best.matched];
  const found = best.start < 0 ? undefined : hay[best.start + best.matched];
  return `${label}: line ${best.matched + 1} of ${block.length} differs. Central: ${JSON.stringify(expected)}. Copy: ${
    found === undefined ? "no matching start" : JSON.stringify(found)
  }`;
}

/** How a copy of the gate (a shell script) differs from the central surface. Empty when it carries all of it. */
export function scriptDifferences(scriptText: string, surface: FilterSurface): string[] {
  const lines = normalizeLines(scriptText);
  const problems = [
    missingBlock(lines, surface.collect, "pointer collection step"),
    missingBlock(lines, surface.classify, "classification"),
  ].filter((problem): problem is string => problem !== null);
  if (!scriptText.includes(`"$dir" ${surface.flags} >`)) {
    problems.push(`validator flags: the script does not run the validator with "${surface.flags}"`);
  }
  return problems;
}

/** How two copies of the central workflow differ in the gate. Empty when the gates are the same. */
export function surfaceDifferences(central: FilterSurface, vendored: FilterSurface): string[] {
  const problems: string[] = [];
  if (central.flags !== vendored.flags) {
    problems.push(`validator flags: central "${central.flags}", vendored "${vendored.flags}"`);
  }
  for (const part of ["collect", "classify"] as const) {
    const a = central[part];
    const b = vendored[part];
    const at = a.findIndex((line, index) => line !== b[index]);
    if (a.length !== b.length || at >= 0) {
      const index = at >= 0 ? at : Math.min(a.length, b.length);
      problems.push(
        `${part}: line ${index + 1} differs. Central: ${JSON.stringify(a[index])}. Vendored: ${JSON.stringify(b[index])}`,
      );
    }
  }
  return problems;
}

/**
 * The text of a workflow file over HTTP. A network error or a 5xx answer is tried once more after
 * `retryDelayMs`, because a CDN blip is not a drift. Any other status throws at once, and so does
 * the second failure, because a file that cannot be read is not "no drift" either.
 */
export async function fetchWorkflow(url: string, retryDelayMs = 2_000): Promise<string> {
  let failure = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "nemar-cli-validation-filter-drift-test" },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 200) return await response.text();
      failure = `answered ${response.status}`;
      if (response.status < 500) break;
    } catch (error) {
      failure = `could not be reached: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  throw new Error(`${url} ${failure}, so the central filter could not be read`);
}
