/**
 * The runner-fact contract of a derivative (plan derivative-store-direct, card D6): the private runner
 * file, the runner facts no other product file may hold and the check that finds them, which recipe
 * versions go direct, and the public description, held over the recipes' real products.
 * `test/fixtures/derivative-public-view/` holds a real nemar-floor product at 1.0.0-b5 (runner facts in its records)
 * and at 1.0.0-b7 (runner facts in its runner file only; not listed), and the ICA views
 * fixture of nemar-process at 1.0.0-b5 (runner facts in its records) and at 1.0.0-b6 (runner facts in its runner
 * file only, card B6); its README names every source.
 *
 * Real code, no mocks: the module is pure, so every test calls it.
 *
 * CI TIER: unit-pure. Offline: it reads the fixtures from disk.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { PIPELINE_RELEASE_LABEL_RE } from "../shared/contract/compute.js";
import {
  DERIVATIVE_RELEASE_LABEL_RE,
  DERIVATIVE_RELEASE_PROVIDER_RE,
  FULL_DESCRIPTION_FORMAT,
  GRANDFATHERED_RECIPES,
  PRIVATE_FILES,
  PUBLIC_DESCRIPTION_FORMAT,
  PUBLIC_GENERATED_BY,
  PublicViewError,
  RUNNER_FACT_COLUMNS,
  RUNNER_FACT_KEYS,
  RUNNER_FACT_PARENTED,
  type RunnerFactProblem,
  SEPARATED_RECIPES,
  directRule,
  isPrivate,
  publicDescription,
  publicDescriptionText,
  runnerFactProblems,
} from "../shared/contract/derivative-public-view.js";
import { PIPELINE_MANIFEST_PROVIDER_RE } from "../shared/contract/pipeline-release.js";

const FIXTURES = join(import.meta.dir, "fixtures", "derivative-public-view");
const encode = (text: string) => new TextEncoder().encode(text);

function product(name: string): { path: string; bytes: Uint8Array }[] {
  const root = join(FIXTURES, name);
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()
    .map((path) => ({ path, bytes: new Uint8Array(readFileSync(join(root, path))) }));
}

/** Every problem of a product, as `path pointer` (or `path column ...` / `path unreadable`). */
function problemsOf(files: { path: string; bytes: Uint8Array }[]): string[] {
  return files.flatMap((file) =>
    runnerFactProblems(file.path, file.bytes).map((p: RunnerFactProblem) =>
      p.kind === "member"
        ? `${file.path} ${p.pointer}`
        : p.kind === "column"
          ? `${file.path} column ${p.column}`
          : `${file.path} unreadable`,
    ),
  );
}

const FLOOR = product("nemar-floor");
const FLOOR_B7 = product("nemar-floor-b7");
const ICA = product("nemar-ica");
const ICA_B6 = product("nemar-ica-b6");
const ENGINE = "/extensions/nemar/engine";
const ENGINE_FACTS = [
  `${ENGINE}/environment/MKL_NUM_THREADS`,
  `${ENGINE}/environment/NUMEXPR_NUM_THREADS`,
  `${ENGINE}/environment/OMP_NUM_THREADS`,
  `${ENGINE}/environment/OPENBLAS_NUM_THREADS`,
  `${ENGINE}/threadpools`,
  `${ENGINE}/threads`,
];
const FLOOR_RECORD = "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarfloor_signalJourney.json";
const ICA_RECORD = "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarica_signalJourney.json";
const ICA_DOCUMENT = "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarica_ica.json";

describe("runnerFactProblems over the real nemar-floor 1.0.0-b5 product", () => {
  test("the product is whole: records, table, decisions and per-recording files", () => {
    expect(FLOOR.map((f) => f.path)).toEqual([
      "desc-nemarfloor_dataquality.json",
      "desc-nemarfloor_decisions.json",
      "desc-nemarfloor_recordings.tsv",
      "desc-nemarfloor_signalJourney.json",
      "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarfloor_badsegments.tsv",
      "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarfloor_channels.tsv",
      "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarfloor_filters.json",
      "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarfloor_qc.json",
      "sub-CUCOV076/eeg/sub-CUCOV076_task-COVID_desc-nemarfloor_samplemask.tsv",
      FLOOR_RECORD,
    ]);
  });

  test("it finds the engine stamp's threads, threadpools and *_NUM_THREADS, and nothing else", () => {
    expect(problemsOf(FLOOR).sort()).toEqual(
      ["desc-nemarfloor_signalJourney.json", FLOOR_RECORD]
        .flatMap((path) => ENGINE_FACTS.map((pointer) => `${path} ${pointer}`))
        .sort(),
    );
  });

  test("no hardware fact: the members found are thread counts and pins only", () => {
    const members = FLOOR.flatMap((f) => runnerFactProblems(f.path, f.bytes)).map((p) =>
      p.kind === "member" ? p.member : p.kind,
    );
    expect(new Set(members)).toEqual(
      new Set([
        "threads",
        "threadpools",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
        "OMP_NUM_THREADS",
        "OPENBLAS_NUM_THREADS",
      ]),
    );
  });
});

describe("runnerFactProblems over the real nemar-floor 1.0.0-b7 product, a Zarr run", () => {
  const RUNNER_FILE = "desc-nemarfloor_runner.json";

  test("the product is whole but for its signals, and says its version", () => {
    const names = FLOOR_B7.map((f) => f.path);
    expect(names.filter((n) => !n.includes("/"))).toEqual([
      "desc-nemarfloor_dataquality.json",
      "desc-nemarfloor_decisions.json",
      "desc-nemarfloor_inputstores.json",
      "desc-nemarfloor_recordings.tsv",
      RUNNER_FILE,
      "desc-nemarfloor_signalJourney.json",
    ]);
    for (const run of ["run-4", "run-8"]) {
      expect(
        names.filter((n) => n.includes(`_${run}_`)).map((n) => n.split("nemarfloor_")[1]),
      ).toEqual([
        "badsegments.tsv",
        "channels.tsv",
        "filters.json",
        "qc.json",
        "samplemask.tsv",
        "signalJourney.json",
      ]);
    }
    const record = FLOOR_B7.find((f) => f.path === "desc-nemarfloor_signalJourney.json");
    const text = new TextDecoder().decode(record?.bytes);
    expect(JSON.parse(text).extensions.nemar.recipe).toMatchObject({
      id: "nemar-floor",
      version: "1.0.0-b7",
    });
  });

  test("no public file holds a runner fact, and the runner file holds the thread facts", () => {
    expect(problemsOf(FLOOR_B7.filter((f) => !isPrivate(f.path)))).toEqual([]);
    const facts = problemsOf(FLOOR_B7.filter((f) => isPrivate(f.path)));
    expect(facts).toHaveLength(6);
    expect(
      facts.every((fact) => fact.startsWith(`${RUNNER_FILE} /jobs/0/extensions/nemar/engine/`)),
    ).toBe(true);
  });
});

describe("runnerFactProblems over the ICA fixture", () => {
  const pointersOf = (path: string) => {
    const file = ICA.find((f) => f.path === path);
    if (file === undefined) throw new Error(`no fixture ${path}`);
    return runnerFactProblems(file.path, file.bytes).map((p) =>
      p.kind === "member" ? p.pointer : p.kind,
    );
  };

  const STAMP = [
    `${ENGINE}/environment/MKL_NUM_THREADS`,
    `${ENGINE}/environment/NUMEXPR_NUM_THREADS`,
    `${ENGINE}/environment/OMP_NUM_THREADS`,
    `${ENGINE}/environment/OPENBLAS_NUM_THREADS`,
    `${ENGINE}/threadpools`,
    `${ENGINE}/threadpools/0/num_threads`,
    `${ENGINE}/threads`,
  ];

  test("the per-recording record names the GPU, the threads and the parallel width, exactly", () => {
    expect(pointersOf(ICA_RECORD).sort()).toEqual([
      ...STAMP,
      "/extensions/nemar/ica/gpu_allocator_limit_mb",
      "/extensions/nemar/ica/gpu_memory_cap_mb",
      "/extensions/nemar/ica/gpu_name",
      "/extensions/nemar/ica/iclabel/onnxruntime_threads",
      "/extensions/nemar/ica/pamica/threads",
      "/extensions/nemar/ica/parallel_width",
      "/extensions/nemar/ica/threads",
      "/processingSteps/11/parameters/threads",
    ]);
  });

  test("_ica.json names the GPU and the threads", () => {
    expect(pointersOf(ICA_DOCUMENT)).toEqual([
      "/gpu_memory_cap_mb",
      "/gpu_name",
      "/iclabel/onnxruntime_threads",
      "/pamica/threads",
      "/threads",
    ]);
  });

  test("the dataset record names the width plan's width and limit, not its other members", () => {
    expect(pointersOf("desc-nemarica_signalJourney.json").sort()).toEqual([
      ...STAMP,
      "/extensions/nemar/ica_run/parallel/allocator_limit_mb",
      "/extensions/nemar/ica_run/parallel/width",
      "/extensions/nemar/ica_run/threads",
    ]);
  });

  test("the device facts are public: never reported, though the fixture holds them", () => {
    const record = JSON.parse(
      new TextDecoder().decode(ICA.find((f) => f.path === ICA_RECORD)?.bytes),
    ).extensions.nemar.ica;
    expect(record).toMatchObject({ device: "cpu", device_reason: "requested", fallback: false });
    const dataset = JSON.parse(
      new TextDecoder().decode(
        ICA.find((f) => f.path === "desc-nemarica_signalJourney.json")?.bytes,
      ),
    ).extensions.nemar;
    expect(dataset.devices).toEqual({ cpu: 1 });
    const table = ICA.find((f) => f.path === "desc-nemarica_recordings.tsv");
    const header = new TextDecoder().decode(table?.bytes).split("\n")[0].split("\t");
    for (const column of ["device", "device_reason", "fallback"]) expect(header).toContain(column);
    expect(
      runnerFactProblems("desc-nemarica_recordings.tsv", table?.bytes ?? new Uint8Array()),
    ).toEqual([]);
    const all = ICA.flatMap((f) => runnerFactProblems(f.path, f.bytes)).map((p) =>
      p.kind === "member" ? p.member : p.kind,
    );
    for (const name of [
      "device",
      "device_requested",
      "device_reason",
      "fallback",
      "devices",
      "fallbacks",
      "event",
      "use_gpu",
    ]) {
      expect(all).not.toContain(name);
    }
    const events = JSON.stringify({
      device: "cuda",
      device_reason: "gpu_idle",
      fallback: true,
      devices: { cuda: 1, cpu: 2 },
      fallbacks: [{ event: "cuda_oom", path: "sub-01/eeg/x.edf" }],
      parameters: { use_gpu: true },
    });
    expect(runnerFactProblems("x.json", encode(events))).toEqual([]);
  });

  test("only the two records and _ica.json hold a runner fact", () => {
    const holding = ICA.filter((f) => runnerFactProblems(f.path, f.bytes).length > 0).map(
      (f) => f.path,
    );
    expect(holding).toEqual(["desc-nemarica_signalJourney.json", ICA_DOCUMENT, ICA_RECORD]);
  });
});

describe("runnerFactProblems over the nemar-ica 1.0.0-b6 product, its runner facts separated (card B6)", () => {
  const RUNNER_FILE = "desc-nemarica_runner.json";
  const json = (path: string) =>
    JSON.parse(new TextDecoder().decode(ICA_B6.find((f) => f.path === path)?.bytes));

  test("it is the b5 fixture's product at 1.0.0-b6, plus the job's runner file", () => {
    expect(ICA_B6.map((f) => f.path)).toEqual([...ICA.map((f) => f.path), RUNNER_FILE].sort());
    expect(json(ICA_DOCUMENT).recipeVersion).toBe("1.0.0-b6");
    expect(json(RUNNER_FILE).recipe).toEqual({ id: "nemar-ica", version: "1.0.0-b6" });
  });

  test("outside its runner file no file holds a runner fact, where the b5 files held them (MUTATION: a runner fact left in _ica.json)", () => {
    const outside = ICA_B6.filter((f) => !isPrivate(f.path));
    expect(outside.map((f) => f.path)).not.toContain(RUNNER_FILE);
    expect(outside).toHaveLength(ICA_B6.length - 1);
    expect(problemsOf(outside)).toEqual([]);
    // the same files at b5 held them, so the check is not passing for want of anything to find
    expect(problemsOf(ICA).length).toBeGreaterThan(0);
  });

  test("the runner file is the one private file, and it holds the facts the b5 records held (MUTATION: drop gpu_name from RUNNER_FACT_KEYS)", () => {
    const runner = ICA_B6.filter((f) => isPrivate(f.path));
    expect(runner.map((f) => f.path)).toEqual([RUNNER_FILE]);
    const members = new Set(
      runner
        .flatMap((f) => runnerFactProblems(f.path, f.bytes))
        .map((p) => (p.kind === "member" ? p.member : p.kind)),
    );
    for (const name of ["gpu_name", "threads", "threadpools", "OMP_NUM_THREADS", "width"]) {
      expect([name, members.has(name)]).toEqual([name, true]);
    }
  });
});

describe("runnerFactProblems on its own", () => {
  test("a width is found under parallel and nowhere else", () => {
    const text = JSON.stringify({
      parallel: { width: 2, k: 5 },
      transition: { width: 3 },
      width: 4,
      list: { parallel: [{ width: 5 }] },
    });
    expect(runnerFactProblems("x.json", encode(text))).toEqual([
      { kind: "member", member: "width", pointer: "/parallel/width" },
    ]);
  });

  test("names match exactly, keys are escaped in the pointer, and nesting is no limit", () => {
    const text = JSON.stringify({ "a/b": { "c~d": { threads: 1 } }, Threads: 1, gpu_names: 1 });
    expect(runnerFactProblems("x.json", encode(text))).toEqual([
      { kind: "member", member: "threads", pointer: "/a~1b/c~0d/threads" },
    ]);
    const deep = `${'{"a":'.repeat(2000)}{"gpu_name":"x"}${"}".repeat(2000)}`;
    const found = runnerFactProblems("x.json", encode(deep));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "member", member: "gpu_name" });
  });

  test("a million array items do not overflow the stack", () => {
    const text = `[${"0,".repeat(1_000_000)}{"threads":1}]`;
    expect(runnerFactProblems("x.json", encode(text))).toEqual([
      { kind: "member", member: "threads", pointer: "/1000000/threads" },
    ]);
  });

  test("an object that repeats a member name is unreadable, wherever it is", () => {
    const hidden: RunnerFactProblem = { kind: "unreadable", reason: "duplicate key" };
    expect(runnerFactProblems("x.json", encode('{"a":{"threads":1},"a":1}'))).toEqual([hidden]);
    expect(runnerFactProblems("x.json", encode('[{"b":[{"x":1,"x":2}]}]'))).toEqual([hidden]);
    expect(runnerFactProblems("x.json", encode('{"a":1,"\\u0061":2}'))).toEqual([hidden]);
    // the same name in two objects, as a value, or with escaped quotes is not a repeat
    expect(
      runnerFactProblems(
        "x.json",
        encode('{"a":{"a":"a"},"b":["a","a"],"c\\"":{"a":1},"d":"x\\""}'),
      ),
    ).toEqual([]);
  });

  test("a TSV header loses one byte order mark, and a quoted header field is unreadable", () => {
    const bom = String.fromCodePoint(0xfeff);
    expect(runnerFactProblems("x.tsv", encode(`${bom}path\tdevice\na\tcpu\n`))).toEqual([]);
    expect(runnerFactProblems("x.tsv", encode('path\t"device"\na\tcpu\n'))).toEqual([
      { kind: "unreadable", reason: "quoted header" },
    ]);
    expect(runnerFactProblems("x.tsv", encode(`${bom}"path"\n`))).toEqual([
      { kind: "unreadable", reason: "quoted header" },
    ]);
  });

  test("a file it cannot parse answers unreadable; any other file answers none", () => {
    expect(runnerFactProblems("x.json", encode('{"threads": 1,}'))).toEqual([
      { kind: "unreadable", reason: "not JSON" },
    ]);
    expect(runnerFactProblems("x.json", new Uint8Array([0x7b, 0xff, 0x7d]))).toEqual([
      { kind: "unreadable", reason: "not UTF-8" },
    ]);
    expect(runnerFactProblems("x.tsv", new Uint8Array([0xff]))).toEqual([
      { kind: "unreadable", reason: "not UTF-8" },
    ]);
    // it parses, never scans: a fact's name in text or in a value is not a member
    expect(runnerFactProblems("x.bin", encode('{"threads": 1}'))).toEqual([]);
    expect(runnerFactProblems("x.json", encode('{"note": "\\"threads\\": 8"}'))).toEqual([]);
    expect(runnerFactProblems("x.tsv", encode("path\tthreads\na\t1\n"))).toEqual([]);
  });

  test("the lists: no name twice, no column yet, one parented pair", () => {
    expect(new Set(RUNNER_FACT_KEYS).size).toBe(RUNNER_FACT_KEYS.length);
    expect(RUNNER_FACT_COLUMNS).toEqual([]);
    expect(RUNNER_FACT_PARENTED).toEqual([{ parent: "parallel", member: "width" }]);
    expect(RUNNER_FACT_KEYS).not.toContain("width");
    expect(RUNNER_FACT_KEYS).not.toContain("parallel");
  });
});

describe("the private file", () => {
  test("the runner file is private, every product file is not", () => {
    expect([...PRIVATE_FILES]).toEqual(["_runner.json"]);
    expect(isPrivate("desc-nemarica_runner.json")).toBe(true);
    expect(isPrivate("desc-nemarfloor_runner.json")).toBe(true);
    expect(isPrivate("sub-01/eeg/sub-01_signalJourney.json")).toBe(false);
    expect(isPrivate("desc-nemarica_runner.json.bak")).toBe(false);
    for (const file of [...FLOOR, ...ICA]) expect(isPrivate(file.path)).toBe(false);
  });
});

describe("directRule", () => {
  test("floor b5 is published as written; nothing else goes direct today, floor b7 included", () => {
    expect(directRule("nemar-floor", "1.0.0-b5")).toBe("as_written");
    expect(directRule("nemar-floor", "1.0.0-b7")).toBeNull();
    expect(directRule("nemar-ica", "1.0.0-b7")).toBeNull();
    expect(directRule("nemar-floor", "1.0.0-b6")).toBeNull();
    expect(directRule("nemar-floor", "1.0.0-b4")).toBeNull();
    expect(directRule("nemar-floor", "1.0.0-b5 ")).toBeNull();
    expect(directRule("nemar-floor", "1.0.0")).toBeNull();
    expect(directRule("nemar-ica", "1.0.0-b5")).toBeNull();
    expect(directRule("other", "1.0.0")).toBeNull();
    expect(SEPARATED_RECIPES).toEqual([]);
  });

  test("a version added to the separated list is checked, by exact match only", () => {
    const lists = {
      grandfathered: GRANDFATHERED_RECIPES,
      separated: [...SEPARATED_RECIPES, { recipe: "nemar-ica", recipe_version: "1.0.0-b6" }],
    };
    expect(directRule("nemar-ica", "1.0.0-b6", lists)).toBe("checked");
    expect(directRule("nemar-ica", "1.0.0-b7", lists)).toBeNull();
    expect(directRule("nemar-ica", "1.0.0", lists)).toBeNull();
    expect(directRule("nemar-floor", "1.0.0-b5", lists)).toBe("as_written");
  });

  test("no version is in both lists", () => {
    for (const g of GRANDFATHERED_RECIPES) {
      const both = SEPARATED_RECIPES.some(
        (s) => s.recipe === g.recipe && s.recipe_version === g.recipe_version,
      );
      expect(both).toBe(false);
    }
  });
});

describe("publicDescription", () => {
  const files = [
    { path: "desc-nemarfloor_runner.json", size: 120, sha256: "c".repeat(64) },
    ...FLOOR.map((f, i) => ({
      path: f.path,
      size: f.bytes.length,
      sha256: (i + 1).toString(16).padStart(64, "0"),
    })),
  ];
  const full = {
    format: FULL_DESCRIPTION_FORMAT,
    key_text: "nemar.derivative-key.v1\n...",
    key: "a".repeat(64),
    GeneratedBy: {
      recipe: "nemar-floor",
      recipe_version: "1.0.0-b5",
      engine: "eegprep==0.5.0",
      image_digest: `sha256:${"b".repeat(64)}`,
      job_id: "job-1",
      process: { build: "source", commit: null, version: "0.1.10" },
    },
    SourceDatasets: [
      { id: "nm099996", version: "1.0.0", doi: null, license: "CC0-1.0", license_tier: "public" },
    ],
    Profile: "archive",
    Citation: "Derived from nm099996 version 1.0.0 by NEMAR's nemar-floor 1.0.0-b5.",
    Attribution: "A dataset, by its authors, version 1.0.0, CC0-1.0.",
    files,
  };

  test("the format matches the full description's describe writes", () => {
    const source = readFileSync(
      join(import.meta.dir, "..", "backend", "src", "services", "compute-derivatives.ts"),
      "utf8",
    );
    expect(source).toContain(
      `export const DERIVATIVE_DESCRIPTION_FORMAT = "${FULL_DESCRIPTION_FORMAT}";`,
    );
  });

  test("drops the runner file and keeps every other file's size and digest unchanged", () => {
    const out = publicDescription(full);
    expect(out.format).toBe(PUBLIC_DESCRIPTION_FORMAT);
    expect(Object.keys(out)).toEqual(Object.keys(full));
    expect(out.GeneratedBy).toEqual({
      recipe: "nemar-floor",
      recipe_version: "1.0.0-b5",
      engine: "eegprep==0.5.0",
      image_digest: `sha256:${"b".repeat(64)}`,
      job_id: "job-1",
    });
    expect(Object.keys(out.GeneratedBy)).toEqual([...PUBLIC_GENERATED_BY]);
    expect(out.SourceDatasets).toEqual(full.SourceDatasets);
    expect(out.Attribution).toBe(full.Attribution);
    expect(out.files).toEqual(files.slice(1));
    const text = publicDescriptionText(out);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).not.toContain("_runner.json");
    expect(text).not.toContain('"process"');
    expect(publicDescriptionText(publicDescription(full))).toBe(text);
  });

  test("refuses a description it cannot read", () => {
    const refused = (input: unknown) => {
      try {
        publicDescription(input);
      } catch (error) {
        expect(error).toBeInstanceOf(PublicViewError);
        return (error as PublicViewError).code;
      }
      return "accepted";
    };
    expect(refused(full)).toBe("accepted");
    expect(refused({ ...full, format: PUBLIC_DESCRIPTION_FORMAT })).toBe("description");
    for (const required of [
      "recipe",
      "recipe_version",
      "engine",
      "image_digest",
      "job_id",
    ] as const) {
      const { [required]: _dropped, ...lacking } = full.GeneratedBy;
      expect(refused({ ...full, GeneratedBy: lacking })).toBe("description");
    }
    expect(refused({ ...full, files: [...files, files[1]] })).toBe("description");
    expect(refused({ ...full, files: [{ path: "a", size: -1, sha256: "c".repeat(64) }] })).toBe(
      "description",
    );
    expect(refused({ ...full, files: undefined })).toBe("description");
  });

  const release = { provider: "nemar", release: "0.1.12", manifest_sha256: "a".repeat(64) };
  const withRelease = (value: unknown) => ({
    ...full,
    GeneratedBy: { ...full.GeneratedBy, release: value },
  });

  test("release provenance patterns match the manifest provider and compute release label", () => {
    expect(DERIVATIVE_RELEASE_PROVIDER_RE).toEqual(PIPELINE_MANIFEST_PROVIDER_RE);
    expect(DERIVATIVE_RELEASE_LABEL_RE).toEqual(PIPELINE_RELEASE_LABEL_RE);
  });

  test("keeps optional release provenance after the required public fields", () => {
    const result = publicDescription(withRelease(release)).GeneratedBy;
    expect(result.release).toEqual(release);
    expect(Object.keys(result)).toEqual([...PUBLIC_GENERATED_BY, "release"]);
    expect(publicDescription(full).GeneratedBy).not.toHaveProperty("release");
  });

  test.each([
    ["an extra key", { ...release, internal: "private" }],
    ["a short hash", { ...release, manifest_sha256: "a".repeat(63) }],
    ["an invalid provider", { ...release, provider: "NEMAR" }],
    ["a hyphenated provider", { ...release, provider: "ne-mar" }],
    ["an invalid version label", { ...release, release: "0.1 12" }],
    ["a null value", null],
  ])("refuses release provenance with %s", (_name, value) => {
    expect(() => publicDescription(withRelease(value))).toThrow(PublicViewError);
  });
});
