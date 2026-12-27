/**
 * The runner-fact contract of a derivative (plan derivative-store-direct, card D6): the one product
 * file that holds a job's runner facts, the facts no other product file may hold, a check that finds
 * them, which recipe versions may enter the public store and whether their products are checked, and
 * the public `derivative.json`.
 * Pure and import-free, like `./derivatives.ts`, so the Worker, the command-line interface and the
 * recipes' vendored copy of the lists hold one definition.
 *
 * THE RULE. A runner fact is the runner's hardware identity or capacity (a model name; a memory cap,
 * limit or grant; a width chosen from the runner's memory; a peak or a measurement of memory) or a
 * thread count or pin the run used.
 * A value computed only from the data and the recipe's constants is not one, even when it is in
 * mebibytes.
 * The device facts are not runner facts either, and stay public (the owner keeps the device kind):
 * they say which kind of device ran a step and why, not the runner's identity or capacity.
 * They are `device`, `device_requested`, `device_reason`, `fallback`, `devices` (the products per
 * device kind), the `event` of each `fallbacks` entry, the `use_gpu` step parameter, and the
 * recordings table's `device`, `device_reason` and `fallback` columns.
 * From the signals release on, the public face never carries a runner fact (`GRANDFATHERED_RECIPES`
 * excepted); administrators read the full records.
 *
 * NOTHING IS REDACTED. A plan hash and the records' content digests cover the record, so a public
 * copy with a fact removed either keeps a digest that a dictionary search over the few possible
 * values reverses, or no longer verifies.
 * Instead the recipes write every runner fact to one private side file per job,
 * `desc-{label}_runner.json` (`PRIVATE_FILES`, `isPrivate`), which goes whole to the private records
 * bucket and whose digest no other file names; every other file is published as the runner wrote it,
 * so every hash in it still verifies.
 * `runnerFactProblems` is the check that a file outside the runner file holds no runner fact.
 *
 * WHICH VERSIONS GO DIRECT. `directRule` answers, for a recipe and its exact version, whether its
 * products enter the public store as written (`GRANDFATHERED_RECIPES`: products published before the
 * runner file existed, by the owner's decision), only after the check passes on every file
 * (`SEPARATED_RECIPES`: versions that write the runner file), or not at all (null: the results
 * bucket).
 * Exact matches only: no version range, no prefix.
 */

/** The format of the full description, `describe` in `backend/src/services/compute-derivatives.ts`. */
export const FULL_DESCRIPTION_FORMAT = "nemar.derivative.v1";

/** The format of the public description, the `derivative.json` the public bucket holds. */
export const PUBLIC_DESCRIPTION_FORMAT = "nemar.derivative-public.v1";

/** The product-relative path suffixes of the private files: a job's runner file. */
export const PRIVATE_FILES = Object.freeze(["_runner.json"] as const);

/** Whether a product file goes whole to the private records bucket and never to the public one. */
export function isPrivate(path: string): boolean {
  return PRIVATE_FILES.some((suffix) => path.endsWith(suffix));
}

/** The JSON member names that state a runner fact, matched exactly at any depth. */
export const RUNNER_FACT_KEYS = Object.freeze([
  // hardware identity and capacity
  "gpu_name",
  "gpu_memory_cap_mb",
  "gpu_allocator_limit_mb",
  "allocator_limit_mb",
  // widths chosen from the runner's memory
  "parallel_width",
  "width_before",
  "width_after",
  // the GPU memory a fallback event measured outside the job's allocator
  "baseline_bytes",
  "baseline_mib",
  "others_bytes",
  "others_mib",
  // thread counts and pins
  "threads",
  "threadpools",
  "num_threads",
  "onnxruntime_threads",
  "max_threads",
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
  "NUMEXPR_NUM_THREADS",
] as const);

/**
 * Generic member names that state a runner fact only under the given parent (the member whose value
 * is the object that holds them): `parallel.width`, the width plan's width, chosen from the runner's
 * memory.
 * The plan's other members are not runner facts (`requested`, a dispatch setting; `k` and
 * `context_mib`, recipe constants; `r_bound` and `r_mib`, computed from the data and the constants),
 * and neither are the device facts (`device`, `device_requested`, `device_reason`, `fallback`,
 * `devices`, `fallbacks[].event`, `use_gpu`, and the table columns `device`, `device_reason` and
 * `fallback`): the kind of device and why, which the module's docblock keeps public.
 */
export const RUNNER_FACT_PARENTED: readonly {
  readonly parent: string;
  readonly member: string;
}[] = Object.freeze([Object.freeze({ parent: "parallel", member: "width" })]);

/** The TSV header names that state a runner fact: none today. */
export const RUNNER_FACT_COLUMNS: readonly string[] = Object.freeze([]);

/** What `runnerFactProblems` found: a member at its JSON Pointer, a column, or an unreadable file. */
export type RunnerFactProblem =
  | { kind: "member"; member: string; pointer: string }
  | { kind: "column"; column: string }
  | { kind: "unreadable"; reason: string };

const KEYS: ReadonlySet<string> = new Set(RUNNER_FACT_KEYS);

function pointerToken(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Whether any object of a JSON text that `JSON.parse` accepted repeats a member name: a tokenizer
 * that tracks the member names of each open object (strings that stand where a key does).
 */
function repeatsMemberName(text: string): boolean {
  const frames: { names: Set<string> | null; key: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const top = frames[frames.length - 1];
      if (top?.names && top.key) {
        const name = JSON.parse(text.slice(i, end + 1)) as string;
        if (top.names.has(name)) return true;
        top.names.add(name);
        top.key = false;
      }
      i = end;
    } else if (c === "{") frames.push({ names: new Set(), key: true });
    else if (c === "[") frames.push({ names: null, key: false });
    else if (c === "}" || c === "]") frames.pop();
    else if (c === ",") {
      const top = frames[frames.length - 1];
      if (top?.names) top.key = true;
    }
  }
  return false;
}

/**
 * The runner facts a product file holds: for a `.json` file every listed member at any depth (and a
 * parented one under its parent), with its JSON Pointer, in document order; for a `.tsv` file every
 * listed column of its header; for a file it cannot decode or parse, one `unreadable` problem; for any
 * other file, none.
 * A JSON object that repeats a member name is `unreadable` (`JSON.parse` keeps the last copy, so an
 * earlier one could hide a fact); a TSV header loses one leading byte order mark, and a quoted header
 * field is `unreadable` (a product's tables are never quoted, so the name read would not be the
 * column's).
 * It parses; it never scans text with a pattern.
 */
export function runnerFactProblems(path: string, bytes: Uint8Array): RunnerFactProblem[] {
  const json = path.endsWith(".json");
  if (!json && !path.endsWith(".tsv")) return [];
  const text = decodeUtf8(bytes);
  if (text === null) return [{ kind: "unreadable", reason: "not UTF-8" }];
  if (!json) {
    const header = (text.startsWith("\uFEFF") ? text.slice(1) : text)
      .split("\n", 1)[0]
      .replace(/\r$/, "")
      .split("\t");
    if (header.some((column) => column.startsWith('"'))) {
      return [{ kind: "unreadable", reason: "quoted header" }];
    }
    return header
      .filter((column) => RUNNER_FACT_COLUMNS.includes(column))
      .map((column) => ({ kind: "column", column }));
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return [{ kind: "unreadable", reason: "not JSON" }];
  }
  if (repeatsMemberName(text)) return [{ kind: "unreadable", reason: "duplicate key" }];
  const problems: RunnerFactProblem[] = [];
  // an explicit stack, so a deeply nested file cannot exhaust the call stack; a member is reported
  // when it is visited, so the problems come in document order
  type Visit = { value: unknown; pointer: string; parent: string | null; fact: string | null };
  const stack: Visit[] = [{ value: document, pointer: "", parent: null, fact: null }];
  while (stack.length > 0) {
    const { value, pointer, parent, fact } = stack.pop() as Visit;
    if (fact !== null) problems.push({ kind: "member", member: fact, pointer });
    const next: Visit[] = [];
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        next.push({ value: item, pointer: `${pointer}/${index}`, parent: null, fact: null });
      });
    } else if (typeof value === "object" && value !== null) {
      for (const [name, inner] of Object.entries(value)) {
        const parented = RUNNER_FACT_PARENTED.some((p) => p.parent === parent && p.member === name);
        next.push({
          value: inner,
          pointer: `${pointer}/${pointerToken(name)}`,
          parent: name,
          fact: KEYS.has(name) || parented ? name : null,
        });
      }
    }
    // one push per visit: a spread of a million arguments would overflow the call stack
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
  }
  return problems;
}

// ---- which versions go direct --------------------------------------------------------------------

/** A recipe at one exact version. */
export interface RecipeVersion {
  readonly recipe: string;
  readonly recipe_version: string;
}

/** The versions whose products enter the public store as written, the check skipped. */
export const GRANDFATHERED_RECIPES: readonly RecipeVersion[] = Object.freeze([
  Object.freeze({ recipe: "nemar-floor", recipe_version: "1.0.0-b5" }),
]);

/**
 * The versions that keep every runner fact in the runner file, whose products must pass the check.
 * A version is listed only once a real product of it has passed (`test/fixtures/derivative-public-view/`), and never
 * for the recipe's name alone. Listing one is enough for an administrator's relocation to move its stored rows into
 * the public bucket, whatever `COMPUTE_PRODUCT_DIRECT` says (ADR 0175 decision 5). None is listed today.
 */
export const SEPARATED_RECIPES: readonly RecipeVersion[] = Object.freeze([]);

export type DirectRule = "as_written" | "checked";

/**
 * How a recipe version's products enter the public store: `as_written` (grandfathered), `checked`
 * (every file must answer no `runnerFactProblems`), or null (not direct: the results bucket).
 * Exact matches only. `lists` is for tests; callers use the default.
 */
export function directRule(
  recipe: string,
  recipeVersion: string,
  lists: {
    grandfathered: readonly RecipeVersion[];
    separated: readonly RecipeVersion[];
  } = { grandfathered: GRANDFATHERED_RECIPES, separated: SEPARATED_RECIPES },
): DirectRule | null {
  const is = (v: RecipeVersion) => v.recipe === recipe && v.recipe_version === recipeVersion;
  if (lists.grandfathered.some(is)) return "as_written";
  if (lists.separated.some(is)) return "checked";
  return null;
}

// ---- the public description ----------------------------------------------------------------------

/** A description that this contract cannot turn into a public one. */
export class PublicViewError extends Error {
  readonly code = "description";
  constructor(message: string) {
    super(message);
    this.name = "PublicViewError";
  }
}

/** A file of the description: its path, size and SHA-256, the bytes the public bucket holds. */
export interface PublicDerivativeFile {
  path: string;
  size: number;
  sha256: string;
}

/** The members of the full description's `GeneratedBy` the public one keeps (`process` is not). */
export const PUBLIC_GENERATED_BY = Object.freeze([
  "recipe",
  "recipe_version",
  "engine",
  "image_digest",
  "job_id",
] as const);

export const PUBLIC_GENERATED_BY_OPTIONAL = Object.freeze(["release"] as const);

// Keep this vendored module import-free. The contract test checks both source patterns.
export const DERIVATIVE_RELEASE_PROVIDER_RE = /^[a-z0-9]{1,32}$/;
export const DERIVATIVE_RELEASE_LABEL_RE = /^[0-9A-Za-z._+-]{1,64}$/;

export interface DerivativeRelease {
  provider: string;
  release: string;
  manifest_sha256: string;
}

export type PublicDerivativeDescription = Record<string, unknown> & {
  format: typeof PUBLIC_DESCRIPTION_FORMAT;
  GeneratedBy: Record<(typeof PUBLIC_GENERATED_BY)[number], unknown> &
    Partial<Record<(typeof PUBLIC_GENERATED_BY_OPTIONAL)[number], DerivativeRelease>>;
  files: PublicDerivativeFile[];
};

const SHA256 = /^[0-9a-f]{64}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Release provenance is a closed object, with the version-label grammar of the pipeline contract. */
export function readDerivativeRelease(value: unknown): DerivativeRelease | null {
  const entry = asRecord(value);
  if (entry === null || Object.keys(entry).length !== 3) return null;
  const { provider, release, manifest_sha256 } = entry;
  if (
    typeof provider !== "string" ||
    !DERIVATIVE_RELEASE_PROVIDER_RE.test(provider) ||
    typeof release !== "string" ||
    !DERIVATIVE_RELEASE_LABEL_RE.test(release) ||
    typeof manifest_sha256 !== "string" ||
    !SHA256.test(manifest_sha256)
  ) {
    return null;
  }
  return { provider, release, manifest_sha256 };
}

function fileEntry(value: unknown, index: number): PublicDerivativeFile {
  const entry = asRecord(value);
  const path = entry?.path;
  const size = entry?.size;
  const sha256 = entry?.sha256;
  if (
    typeof path !== "string" ||
    path === "" ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof sha256 !== "string" ||
    !SHA256.test(sha256)
  ) {
    throw new PublicViewError(`files[${index}] is not {path, size, sha256}`);
  }
  return { path, size, sha256 };
}

/**
 * The public description from the full one (`nemar.derivative.v1`): its members in their order,
 * `format` replaced, `GeneratedBy` cut to its required and optional public members, and `files` the full description's
 * own entries without the private files, each size and digest unchanged (the public bucket holds the
 * runner's bytes).
 * Throws `PublicViewError` for a full description it cannot read or that lists a path twice.
 */
export function publicDescription(full: unknown): PublicDerivativeDescription {
  const description = asRecord(full);
  if (description === null || description.format !== FULL_DESCRIPTION_FORMAT) {
    throw new PublicViewError(`the full description is not ${FULL_DESCRIPTION_FORMAT}`);
  }
  const generatedBy = asRecord(description.GeneratedBy);
  if (generatedBy === null || PUBLIC_GENERATED_BY.some((name) => !(name in generatedBy))) {
    throw new PublicViewError(
      `the full description's GeneratedBy lacks one of ${PUBLIC_GENERATED_BY.join(", ")}`,
    );
  }
  if (!Array.isArray(description.files)) {
    throw new PublicViewError("the full description has no files");
  }
  const seen = new Set<string>();
  const files = description.files.map((f, i) => {
    const entry = fileEntry(f, i);
    if (seen.has(entry.path)) throw new PublicViewError(`files lists ${entry.path} twice`);
    seen.add(entry.path);
    return entry;
  });
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(description)) {
    if (name === "format") out.format = PUBLIC_DESCRIPTION_FORMAT;
    else if (name === "GeneratedBy") {
      const fields = Object.fromEntries(PUBLIC_GENERATED_BY.map((n) => [n, generatedBy[n]]));
      for (const optional of PUBLIC_GENERATED_BY_OPTIONAL) {
        if (!Object.hasOwn(generatedBy, optional)) continue;
        const release = readDerivativeRelease(generatedBy[optional]);
        if (release === null) throw new PublicViewError("GeneratedBy.release is invalid");
        fields[optional] = release;
      }
      out.GeneratedBy = fields;
    } else if (name === "files") out.files = files.filter((f) => !isPrivate(f.path));
    else out[name] = structuredClone(value);
  }
  return out as PublicDerivativeDescription;
}

/** The public description's bytes as the bucket holds them: two-space JSON and a final newline. */
export function publicDescriptionText(description: PublicDerivativeDescription): string {
  return `${JSON.stringify(description, null, 2)}\n`;
}
