/**
 * The memory sizing NEMAR still compares with nemar-process.
 * NEMAR_PROCESS_DIR names the checkout. NEMAR_REQUIRE_PROCESS_RECIPES=1 makes a
 * missing checkout or file fail in CI.
 *
 * A `nemar-floor` job on the Zarr input is granted memory sized from its dataset by nemar-process's own width rule
 * (ADR 0163; `backend/src/services/compute-floor-memory.ts`), so its constants, its formulas and the rule that picks
 * the stores it sizes are copies of `recipes/nemar_process/nemar_floor/parallel.py`, `common/width.py` and
 * `common/zarr_input.py`, compared here as text from the same checkout. The job's read bound is checked
 * against nemar-process's documentation only. Every EEG store with a known size contributes to the grant.
 *
 * The parsing helpers are pinned on literal text by the first cases below.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FLOOR_BASE_MIB,
  FLOOR_BYTES_PER_CHANNEL_SAMPLE,
  FLOOR_MARGIN,
  FLOOR_MAX_WIDTH,
  FLOOR_PARENT_MIB,
  FLOOR_ZARR_CPU_PERCENT,
} from "../backend/src/services/compute-floor-memory";

/**
 * The value of a plain `NAME = <number>` or `NAME = <expression>` assignment at the start of a line of a Python
 * module, as its text with the whitespace collapsed, or null; an annotation and a trailing comment are allowed.
 */
function assignmentOf(py: string, name: string): string | null {
  const m = new RegExp(`^${name}\\s*(?::[^=\\n]+)?=\\s*([^#\\n]+?)\\s*(?:#.*)?$`, "m").exec(py);
  return m === null ? null : (m[1] as string).replace(/\s+/g, " ");
}

/**
 * The body of a `def <name>(...)` of a Python module, at the top level or indented (a method), up to the next
 * non-blank line indented no deeper than the `def`, or null; the first such def wins. Whitespace is collapsed, and
 * none is kept just inside brackets, so a reformat that only moves line breaks reads the same.
 */
function functionBodyOf(py: string, name: string): string | null {
  const start = new RegExp(`^([ \\t]*)(?:async )?def ${name}\\(`, "m").exec(py);
  if (start === null) return null;
  const indent = (start[1] as string).length;
  const lines = py.slice(start.index).split("\n");
  let end = 1;
  for (; end < lines.length; end++) {
    const line = lines[end] as string;
    if (line.trim() === "") continue;
    const depth = line.length - line.trimStart().length;
    // A signature over several lines closes at the def's own depth (`) -> Plan:`): that is not the next statement.
    if (depth <= indent && !line.trimStart().startsWith(")")) break;
  }
  return lines
    .slice(0, end)
    .join("\n")
    .replace(/\s+/g, " ")
    .replace(/([([{]) /g, "$1")
    .replace(/ ([)\]}])/g, "$1")
    .trim();
}

/** The floor's width rule, the helpers it reads sizes through, the Zarr input whose constants it reads, and the docs. */
const FLOOR_PARALLEL = "recipes/nemar_process/nemar_floor/parallel.py";
const ICA_PARALLEL = "recipes/nemar_process/nemar_ica/parallel.py";
const WIDTH_RULES = "recipes/nemar_process/common/width.py";
const ZARR_INPUT = "recipes/nemar_process/common/zarr_input.py";
const RECIPES_DOC = "docs/recipes.md";

describe("the parsing of the nemar-process sources", () => {
  test("an assignment is read as its collapsed text, with an annotation and a trailing comment, never from a comment", () => {
    expect(assignmentOf("BASE_MIB = 256\n", "BASE_MIB")).toBe("256");
    expect(assignmentOf("MARGIN: float = 1.25  # margin\n", "MARGIN")).toBe("1.25");
    expect(assignmentOf('CPU_PERCENT = {"zarr": 31,  "bids": 100}\n', "CPU_PERCENT")).toBe(
      '{"zarr": 31, "bids": 100}',
    );
    expect(assignmentOf("# BASE_MIB = 9\n", "BASE_MIB")).toBeNull();
    expect(assignmentOf("OTHER_BASE_MIB = 9\n", "BASE_MIB")).toBeNull();
  });

  test("a function's body is read up to the next top-level line, whitespace collapsed", () => {
    const py =
      'def a(x: int) -> int:\n    """Doc."""\n    return max(1,\n        x)\n\n\ndef b():\n    pass\n';
    expect(functionBodyOf(py, "a")).toBe('def a(x: int) -> int: """Doc.""" return max(1, x)');
    expect(functionBodyOf(py, "c")).toBeNull();
    const signature = "def p(\n    x: int,\n) -> int:\n    return x\n\n\nY = 1\n";
    expect(functionBodyOf(signature, "p")).toBe("def p(x: int,) -> int: return x");
    // A method: its body ends at the next line no deeper than its def.
    const method =
      "class C:\n    @staticmethod\n    def m(s):\n        return [\n            x for x in s\n        ]\n\n    def n(self):\n        pass\n";
    expect(functionBodyOf(method, "m")).toBe("def m(s): return [x for x in s]");
  });
});

describe("the floor's memory rule matches nemar-process's width rule (ADR 0163)", () => {
  const DIR = process.env.NEMAR_PROCESS_DIR;
  const required = process.env.NEMAR_REQUIRE_PROCESS_RECIPES === "1";
  const files = DIR
    ? [FLOOR_PARALLEL, ICA_PARALLEL, WIDTH_RULES, ZARR_INPUT, RECIPES_DOC].map((f) => join(DIR, f))
    : null;
  const present = files?.every((f) => existsSync(f)) ?? false;

  test.skipIf(!required && !present)(
    "the constants and the three formulas of nemar_floor/parallel.py and common/zarr_input.py are the ones the grant mirrors",
    () => {
      expect(DIR, "no checkout to compare with").toBeDefined();
      for (const f of files ?? []) expect(existsSync(f), `${f} is not there`).toBe(true);
      const parallel = readFileSync(join(DIR as string, FLOOR_PARALLEL), "utf8");
      const ica = readFileSync(join(DIR as string, ICA_PARALLEL), "utf8");
      const zarr = readFileSync(join(DIR as string, ZARR_INPUT), "utf8");
      const width = readFileSync(join(DIR as string, WIDTH_RULES), "utf8");
      const doc = readFileSync(join(DIR as string, RECIPES_DOC), "utf8");
      expect(assignmentOf(parallel, "BASE_MIB")).toBe(String(FLOOR_BASE_MIB));
      expect(assignmentOf(parallel, "BYTES_PER_CHANNEL_SAMPLE")).toBe(
        String(FLOOR_BYTES_PER_CHANNEL_SAMPLE),
      );
      expect(assignmentOf(parallel, "MARGIN")).toBe(String(FLOOR_MARGIN));
      expect(assignmentOf(parallel, "PARENT_MIB")).toBe("BASE_MIB");
      expect(FLOOR_PARENT_MIB).toBe(FLOOR_BASE_MIB);
      expect(assignmentOf(parallel, "CPU_PERCENT")).toContain(`"zarr": ${FLOOR_ZARR_CPU_PERCENT}`);
      expect(assignmentOf(parallel, "MAX_WIDTH")).toBe("zarr_input.MAX_CONCURRENT_READS");
      expect(assignmentOf(zarr, "MAX_CONCURRENT_READS")).toBe(String(FLOOR_MAX_WIDTH));
      // Each recipe's read bound follows the memory granted to the job.
      expect(
        doc.split("\n").find((line) => line.startsWith("The longest store the Zarr input reads")),
      ).toBe(
        "The longest store the Zarr input reads in a job of 16,384 MiB is `parallel.largest(16384)`, 150,689,903 channel-samples, the most whose one-worker peak fits beside the command's own process; at that length the run count is 150,689,903 / (channels times 1.02 times the rate), and the record is largest for few channels at a low rate.",
      );
      // A mebibyte, which R divides by.
      expect(assignmentOf(width, "MIB")).toBe("1 << 20");
      // A store is sized by its one EEG group; none or several is an unknown size.
      // The stores the Zarr input runs: those with ANY EEG group, in index order.
      expect(functionBodyOf(zarr, "is_eeg")).toContain(
        "return any(group.modality.upper() == EEG for group in store.groups)",
      );
      expect(functionBodyOf(zarr, "eeg_stores")).toContain(
        "return [store for store in self.index.stores if self.is_eeg(store)]",
      );
      expect(assignmentOf(zarr, "EEG")).toBe('"EEG"');
      const dimensions = functionBodyOf(width, "store_dimensions");
      expect(dimensions).toContain(
        'groups = [group for group in store.groups if group.modality.upper() == "EEG"]',
      );
      expect(dimensions).toContain("if len(groups) != 1: return None");
      // The stores sized: an unknown size kept as None, a store over the bound dropped; R only when every one is known.
      const plan = functionBodyOf(parallel, "plan_for");
      expect(plan).toContain("if found is None or found[0] * found[1] <= limit");
      expect(functionBodyOf(ica, "plan_for")).toContain(
        "if most_loaded is None or found is None or found[0] * found[1] <= most_loaded",
      );
      expect(plan).toContain(
        "if loaded and all(size is not None for size in loaded): r = worker_mib(max(size for size in loaded if size is not None))",
      );
      expect(parallel).toContain(`def largest(memory_mib: int) -> int:
    """The most channel-samples one worker holds beside the command's own process."""
    numerator, denominator = MARGIN.as_integer_ratio()
    available = (memory_mib - PARENT_MIB) * denominator - BASE_MIB * numerator
    return max(0, available * width_rules.MIB // (BYTES_PER_CHANNEL_SAMPLE * numerator))
`);
      expect(ica).toContain(`def largest(memory_mib: int, stored_bytes: int) -> int:
    """The most channel-samples one fit holds beside the command's own process."""
    numerator, denominator = MARGIN.as_integer_ratio()
    available = (memory_mib - PARENT_MIB - 2 * stored_mib(stored_bytes)) * denominator
    available -= HOST_BASE_MIB * numerator
    return max(0, available * width_rules.MIB // (HOST_BYTES_PER_CHANNEL_SAMPLE * numerator))
`);
      // The formulas, as text: one worker's peak, the cores' width and the memory fit.
      expect(functionBodyOf(parallel, "worker_mib")).toContain(
        "return math.ceil(MARGIN * (BASE_MIB + BYTES_PER_CHANNEL_SAMPLE * channel_samples / width_rules.MIB))",
      );
      expect(functionBodyOf(parallel, "cpu_width")).toContain(
        "return max(1, cores * 100 // CPU_PERCENT[input_kind])",
      );
      expect(functionBodyOf(parallel, "memory_width")).toContain(
        "return max(1, (memory_mib - PARENT_MIB) // r_mib)",
      );
      // The width is the least of the read budget, the cores' width and the count, then the memory fit.
      expect(functionBodyOf(parallel, "plan_for")).toContain(
        "bound = min(MAX_WIDTH, cpu_width(cores, input_kind), most)",
      );
    },
  );
});

describe("Zarr source deltas match nemar-process", () => {
  const dir = process.env.NEMAR_PROCESS_DIR;
  const required = process.env.NEMAR_REQUIRE_PROCESS_RECIPES === "1";
  const path = dir ? join(dir, ZARR_INPUT) : null;

  test("an empty Zarr path tuple compares as an empty list", () => {
    expect(pathLiterals("", true)).toEqual(pathLiterals(""));
    expect(pathLiterals("\n  # No neutral paths\n", true)).toEqual([]);
    expect(pathLiterals(undefined, true)).toBeNull();
  });

  test("Zarr path literals preserve quoted hashes and ignore Python comments", () => {
    expect(pathLiterals(`"root#one/", # "ignored/"\n'root#two/',`, true)).toEqual([
      "root#one/",
      "root#two/",
    ]);
  });

  // These allow-lists identify changes that leave the Zarr input's signal and events intact,
  // so the Worker and recipe can use a serving index built after the dataset tag.
  test.skipIf(!required && (path === null || !existsSync(path)))(
    "the Worker and recipe agree on Zarr delta paths and the Worker stays within the recipe's limit",
    () => {
      if (path === null) throw new Error("NEMAR_PROCESS_DIR must name a nemar-process checkout");
      const source = readFileSync(path, "utf8");
      // Read the exported literals without pulling the Worker's bindings into the root typecheck.
      const worker = readFileSync(
        join(import.meta.dir, "../backend/src/services/zarr-source-check.ts"),
        "utf8",
      );
      const declarations = [
        ["DELTA_ROOTS", /^DELTA_ROOTS[ \t]*=[ \t]*\(([^)]*)\)/m],
        ["NEUTRAL_ROOTS", /^NEUTRAL_ROOTS[ \t]*=[ \t]*\(([^)]*)\)/m],
        ["NEUTRAL_ROOT_FILES", /^NEUTRAL_ROOT_FILES[ \t]*=[ \t]*frozenset\(\s*\{([^}]*)\}\s*\)/m],
      ] as const;
      for (const [name, pythonLiteral] of declarations) {
        const tsLiteral = new RegExp(
          `^export const ZARR_SOURCE_${name}\\s*=\\s*\\[([^\\]]*)\\]\\s+as const;`,
          "m",
        );
        const pythonPaths = pathLiterals(pythonLiteral.exec(source)?.[1], true);
        expect(pythonPaths, `zarr_input.${name} is declared`).not.toBeNull();
        expect(pathLiterals(tsLiteral.exec(worker)?.[1]), `ZARR_SOURCE_${name}`).toEqual(
          pythonPaths,
        );
      }

      // The recipe checks the basename. The Worker also checks that the edit preserves checkout
      // bytes, as required by “A serving index ahead of its tag by NEMAR’s own metadata is staged, as the tag’s”.
      const workerPathPredicate =
        /^export function isNemarOwnedMetadataPath\([^\n]+\n([\s\S]*?)^}/m.exec(worker)?.[1];
      const workerBasename = /parts\.at\(-1\) === ("[^"\n]+")/.exec(workerPathPredicate ?? "")?.[1];
      expect(workerBasename, "Worker delta path basename comparison").toBeDefined();
      expect(workerBasename ?? null, "zarr_input.GITATTRIBUTES").toBe(
        assignmentOf(source, "GITATTRIBUTES"),
      );
      expect(functionBodyOf(source, "delta_path")).toContain(
        'text.rsplit("/", 1)[-1] == GITATTRIBUTES',
      );

      const workerLimit = /^export const ZARR_SOURCE_MAX_DELTA_PATHS\s*=\s*(\d+);$/m.exec(
        worker,
      )?.[1];
      const recipeLimit = assignmentOf(source, "MAX_DELTA_PATHS");
      expect(workerLimit, "ZARR_SOURCE_MAX_DELTA_PATHS").toBeDefined();
      expect(recipeLimit, "zarr_input.MAX_DELTA_PATHS").toMatch(/^\d+$/);
      expect(Number(workerLimit), "Worker delta path limit").toBeLessThanOrEqual(
        Number(recipeLimit),
      );
    },
  );
});

/** Read a comma-separated list of quoted paths. Fail if an entry is an expression. */
function pathLiterals(body: string | undefined, python = false): string[] | null {
  if (body === undefined) return null;
  const contents = python ? body.replace(/("[^"\n]*"|'[^'\n]*')|#[^\n]*/g, "$1") : body;
  if (contents.trim() === "") return [];
  const entries = contents.trim().replace(/,$/, "").split(",");
  return entries
    .map((entry) => {
      const quoted = /^(?:"([^"\n]+)"|'([^'\n]+)')$/.exec(entry.trim());
      if (quoted === null) throw new Error(`Expected a quoted path, got ${entry.trim()}`);
      return (quoted[1] ?? quoted[2]) as string;
    })
    .sort();
}
