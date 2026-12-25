/**
 * A test file's header says which CI tier it runs in; the workflow decides, and the two must agree.
 *
 * `.github/workflows/test.yml` routes a file by text, not by header: a file whose text holds one
 * of three marker names (read from the workflow below, never spelled here) goes to the
 * `integration-dev-shard` matrix (gated by `integration-dev`), which runs with `--retry=2 --timeout 30000` and is not required on dev;
 * every other file goes to the required `unit-pure` job (sharded as `unit-pure-shard`; its file list comes
 * from `scripts/ci/unit-pure-files.sh`, shared with the deploy gate), which runs `bun test` with the default
 * five-second timeout and no retry; a file named `*.integration.test.ts` goes to the integration
 * job whatever its text says. A file whose header claims the process tier, with that word first after the
 * label, goes to neither: `scripts/ci/process-files.sh` lists it, the `process-tier` job runs it, and
 * `scripts/ci/unit-pure-files.sh` skips it, because a file that spawns processes or serves the Worker on
 * loopback must not sit inside a `unit-pure` shard. When the spawn of the CLI moved out of six suites into a shared
 * helper, none of them held a marker any more, all six moved to `unit-pure` while their headers
 * still said "integration", and nothing noticed: a header is a claim, and a claim nothing checks
 * drifts. This file checks it.
 *
 * The routing pattern is parsed out of the two jobs' scripts rather than copied here, so a change
 * to the workflow is followed and a pattern the parser cannot read fails loudly instead of letting
 * every file pass. This file holds none of the marker names itself, so it routes to `unit-pure`
 * like the claim below says it does, and the last test proves it.
 *
 * CI TIER: unit-pure. Offline: it reads the workflow and the test files from disk and runs
 * nothing.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "yaml";

const ROOT = new URL("..", import.meta.url).pathname;

type Tier = "unit-pure" | "integration" | "process";

interface Job {
  steps?: {
    id?: string;
    run?: string;
    uses?: string;
    with?: { filters?: string; repository?: string; ref?: string };
  }[];
  outputs?: Record<string, string>;
  if?: string;
  strategy?: unknown;
}

const workflow = parse(readFileSync(`${ROOT}.github/workflows/test.yml`, "utf8")) as {
  jobs: Record<string, Job>;
};

/** Every `run:` script of a job, in order. */
function scriptsOf(job: string): string[] {
  const steps = workflow.jobs[job]?.steps;
  if (!steps) throw new Error(`test.yml has no job named ${job}`);
  return steps.flatMap((s) => (s.run ? [s.run] : []));
}

interface Routing {
  /** The text the job greps each file for, exactly as the workflow spells it. */
  pattern: string;
  /** What the job does with a file that matches: the other tier takes the rest. */
  onMatch: "continue" | "files+=";
  /** The base names the job skips outright (the live end-to-end suites). */
  skipped: string[];
}

/** The routing of one job, or a thrown error naming what could not be read. */
function routingOf(job: string): Routing {
  return routingOfScripts(`the ${job} job`, scriptsOf(job));
}

/** The routing read from scripts, `label` naming where they came from in an error. */
function routingOfScripts(label: string, scripts: string[]): Routing {
  const found = scripts.flatMap((script) =>
    [...script.matchAll(/grep -Eq '([^']+)' "\$f"; then (continue|files\+=)/g)].map((m) => ({
      script,
      pattern: m[1],
      onMatch: m[2] as Routing["onMatch"],
    })),
  );
  if (found.length !== 1) {
    throw new Error(
      `expected exactly one routing grep in ${label}, found ${found.length}: this guard must be updated with the workflow`,
    );
  }
  const [{ script, pattern, onMatch }] = found;
  const skipLine = script.match(/^\s*([\w.-]+(?:\|[\w.-]+)+)\) continue;;/m);
  if (!skipLine) throw new Error(`${label}'s skip list could not be read`);
  return { pattern, onMatch, skipped: skipLine[1].split("|") };
}

// The required tier's classifier is one script shared with deploy-backend.yml's test-gate.
const unitPure = routingOfScripts("scripts/ci/unit-pure-files.sh", [
  readFileSync(`${ROOT}scripts/ci/unit-pure-files.sh`, "utf8"),
]);
// The gate `integration-dev` runs nothing; its shards (`integration-dev-shard`) route the files.
const integrationDev = routingOf("integration-dev-shard");

const PROCESS_LISTER = readFileSync(`${ROOT}scripts/ci/process-files.sh`, "utf8");
const UNIT_PURE_LISTER = readFileSync(`${ROOT}scripts/ci/unit-pure-files.sh`, "utf8");

/**
 * The pattern `scripts/ci/process-files.sh` greps the first marker line for, read out of the script
 * so a change to it is followed. A pattern that cannot be read fails loudly.
 */
function processPatternOf(script: string): RegExp {
  const found = [...script.matchAll(/grep -Eq '(CI TIER: [^']+)'/g)];
  if (found.length !== 1) {
    throw new Error(
      `expected exactly one tier grep in scripts/ci/process-files.sh, found ${found.length}: this guard must be updated with the script`,
    );
  }
  return new RegExp(found[0][1]);
}
const PROCESS_PATTERN = processPatternOf(PROCESS_LISTER);

/** The first line holding the marker, which is the line `process-files.sh` reads (`grep -m1`). */
function markerLine(text: string): string {
  return text.split("\n").find((line) => line.includes("CI TIER:")) ?? "";
}

/**
 * The marker names, unescaped, so a test can build a file that holds one without this file
 * spelling it. The workflow's pattern is an extended regular expression of plain alternatives
 * with backslash-escaped punctuation, which is also a valid JavaScript pattern.
 */
const MARKERS = unitPure.pattern.split("|").map((alt) => alt.replace(/\\(.)/g, "$1"));
const ROUTING_PATTERN = new RegExp(unitPure.pattern);

/** The tier the workflow gives a file of this name and text: `grep -E` over the whole file. */
function routedTo(name: string, text: string): Tier {
  if (name.endsWith(".integration.test.ts")) return "integration";
  if (PROCESS_PATTERN.test(markerLine(text))) return "process";
  return ROUTING_PATTERN.test(text) ? "integration" : "unit-pure";
}

/**
 * The tier a header claims, from the first `CI TIER:` in the file: the first tier word after it,
 * so "integration, like the other suites" and "this file runs in the integration tier, not
 * `unit-pure`" both read as integration. `undefined` when the file makes no claim, `"unreadable"`
 * when it makes one that names no tier.
 */
function claimedBy(text: string): Tier | "unreadable" | undefined {
  const at = text.indexOf("CI TIER:");
  if (at === -1) return undefined;
  const word = text
    .slice(at + "CI TIER:".length, at + 400)
    .match(/unit-pure|integration|process\b/);
  return word ? (word[0] as Tier) : "unreadable";
}

/** The publish harness's entry point, joined so that this file does not hold it as text. */
const HARNESS_ENTRY = ["startPublish", "Cli("].join("");

/** The files the workflow's loop visits: the same three globs, minus the jobs' skip list. */
function testFiles(): string[] {
  const dirs = ["test", "backend/test", "backend/test/helpers"];
  return dirs
    .flatMap((dir) =>
      readdirSync(`${ROOT}${dir}`)
        .filter((f) => f.endsWith(".test.ts"))
        .map((f) => `${dir}/${f}`),
    )
    .filter((path) => !unitPure.skipped.includes(basename(path)));
}

const files = testFiles().map((path) => ({
  path,
  text: readFileSync(`${ROOT}${path}`, "utf8"),
}));
const claimants = files.flatMap((f) => {
  const claim = claimedBy(f.text);
  return claim ? [{ ...f, claim }] : [];
});

describe("the workflow's routing can be read", () => {
  test("both tiers route on the same pattern, and the pure tier is the one that skips a match", () => {
    expect(integrationDev.pattern).toBe(unitPure.pattern);
    expect(unitPure.onMatch).toBe("continue");
    expect(integrationDev.onMatch).toBe("files+=");
    expect(integrationDev.skipped).toEqual(unitPure.skipped);
  });

  test("the pattern is a short list of plain marker names, and the skip list is not empty", () => {
    expect(MARKERS.length).toBeGreaterThanOrEqual(2);
    for (const marker of MARKERS) expect(marker).toMatch(/^[A-Za-z_][\w(]*$/);
    expect(unitPure.skipped.length).toBeGreaterThan(0);
  });
});

describe("a header's tier claim is the tier the workflow gives the file", () => {
  test("unit-pure files declare no live hosts", () => {
    const call = /\b(?:allowLiveHosts|allowPublicReadHosts)\s*\(/;
    const offending = files
      .filter(({ text }) => claimedBy(text) === "unit-pure" && call.test(text))
      .map(({ path }) => path);
    expect(offending).toEqual([]);
  });

  test("the guard reads claims from files at all, in every tier", () => {
    // A guard whose scan found nothing would pass for ever.
    expect(claimants.some((f) => f.claim === "unit-pure")).toBe(true);
    expect(claimants.some((f) => f.claim === "integration")).toBe(true);
    expect(claimants.some((f) => f.claim === "process")).toBe(true);
  });

  for (const { path, text, claim } of claimants) {
    test(`${path} claims ${claim}`, () => {
      expect(claim).not.toBe("unreadable");
      expect(routedTo(basename(path), text)).toBe(claim);
    });
  }

  test("every suite that spawns the CLI through the publish harness makes a claim", () => {
    // These are the suites whose tier moved when the spawn moved into the helper.
    const harnessed = files.filter((f) => f.text.includes(HARNESS_ENTRY));
    expect(harnessed.length).toBeGreaterThanOrEqual(6);
    for (const f of harnessed) expect(claimedBy(f.text), f.path).toBeDefined();
  });

  test("this file claims unit-pure and holds no marker, so the claim is true", () => {
    const self = files.find((f) => f.path === "test/ci-tier-routing.unit.test.ts");
    expect(self).toBeDefined();
    expect(claimedBy(self?.text ?? "")).toBe("unit-pure");
    expect(routedTo("ci-tier-routing.unit.test.ts", self?.text ?? "")).toBe("unit-pure");
  });
});

describe("the process tier is its own job and no unit-pure shard runs a process file", () => {
  const processFiles = claimants.filter((f) => f.claim === "process");

  test("a file claiming process is routed to process, so it cannot fall back to unit-pure", () => {
    expect(processFiles.length).toBeGreaterThan(0);
    for (const f of processFiles) {
      expect(markerLine(f.text), f.path).toMatch(/CI TIER: process([^A-Za-z-]|$)/);
      expect(routedTo(basename(f.path), f.text), f.path).toBe("process");
    }
  });

  test("a process file holds no integration marker and is not named *.integration.test.ts", () => {
    // Otherwise the integration-dev job would run it as well and it would run twice.
    for (const f of processFiles) {
      expect(f.path, f.path).not.toMatch(/\.integration\.test\.ts$/);
      expect(ROUTING_PATTERN.test(f.text), f.path).toBe(false);
    }
  });

  test("unit-pure-files.sh skips whatever process-files.sh lists", () => {
    expect(UNIT_PURE_LISTER).toContain("scripts/ci/process-files.sh");
    expect(UNIT_PURE_LISTER).toMatch(/grep -Fxq -- "\$f" <<<"\$process_files"; then continue/);
  });

  test.each(["scripts/identifier-screen-ci*.ts", "scripts/identifier-fleet-*.ts"])(
    "%s changes trigger the process tier",
    (glob) => {
      const changes = workflow.jobs.changes;
      const filter = changes.steps?.find((step) => step.id === "filter");
      const filters = parse(filter?.with?.filters ?? "") as Record<string, string[]>;
      expect(filters.cli).toContain(glob);
      expect(changes.outputs?.unit_pure_due).toContain("steps.filter.outputs.cli == 'true'");
      expect(workflow.jobs["process-tier"].if).toBe(
        "needs.changes.outputs.unit_pure_due == 'true'",
      );
    },
  );

  test("the process-tier job runs the lister and refuses an empty list", () => {
    const scripts = scriptsOf("process-tier").join("\n");
    expect(scripts).toContain("scripts/ci/process-files.sh");
    expect(scripts).toMatch(/\$\{#files\[@\]\}" -gt 0/);
    expect(scripts).not.toContain("unit-pure-files.sh");
  });

  test("the deploy gate also runs the process list, and refuses an empty one", () => {
    // The pure list skips process files, so without this step a deploy would not run them.
    const deploy = parse(readFileSync(`${ROOT}.github/workflows/deploy-backend.yml`, "utf8")) as {
      jobs: Record<string, Job>;
    };
    const steps = (deploy.jobs["test-gate-static"]?.steps ?? []).flatMap((s) =>
      s.run ? [s.run] : [],
    );
    const runners = steps.filter((s) => s.includes("scripts/ci/process-files.sh"));
    expect(runners.length).toBe(1);
    expect(runners[0]).toMatch(/\$\{#files\[@\]\}" -gt 0/);
    expect(runners[0]).toMatch(/bun test "\$\{files\[@\]\}"/);
  });

  test("both jobs that run the process list install git-annex before it", () => {
    // A spawned `dataset` command runs git-annex; without it the deploy gate failed every
    // dev deploy from 2026-12-17 on "git: 'annex' is not a git command".
    const deploy = parse(readFileSync(`${ROOT}.github/workflows/deploy-backend.yml`, "utf8")) as {
      jobs: Record<string, Job>;
    };
    const cases: [string, Job | undefined][] = [
      ["test.yml process-tier", workflow.jobs["process-tier"]],
      ["deploy-backend.yml test-gate-static", deploy.jobs["test-gate-static"]],
    ];
    for (const [label, job] of cases) {
      const steps = job?.steps ?? [];
      const install = steps.findIndex((s) => s.uses === "./.github/actions/install-git-annex");
      const runner = steps.findIndex((s) => s.run?.includes("scripts/ci/process-files.sh"));
      expect(runner, label).toBeGreaterThanOrEqual(0);
      expect(install, label).toBeGreaterThanOrEqual(0);
      expect(install, label).toBeLessThan(runner);
    }
  });

  test("no unit-pure shard runs the process lister, and the process job is not a shard", () => {
    expect(scriptsOf("unit-pure-shard").join("\n")).not.toContain("process-files.sh");
    expect(workflow.jobs["process-tier"]?.strategy).toBeUndefined();
  });

  test("the header is read as the first word after the marker", () => {
    expect(claimedBy(" * CI TIER: process. It spawns a child process.")).toBe("process");
    expect(claimedBy(" * CI TIER: unit-pure. It does not spawn a process.")).toBe("unit-pure");
    expect(routedTo("a.test.ts", " * CI TIER: process. Spawns the rig.")).toBe("process");
    // A header that merely mentions the word later is not in the tier the script lists.
    expect(routedTo("a.test.ts", " * CI TIER: unit-pure, not a process.")).toBe("unit-pure");
    expect(routedTo("a.test.ts", " * CI TIER: processing.")).toBe("unit-pure");
  });
});

describe("the guard itself tells the tiers apart", () => {
  const withMarker = `/** x */\n// ${MARKERS[0]}\n`;

  test("a file holding a marker routes to the integration tier, one without routes to unit-pure", () => {
    for (const marker of MARKERS) {
      expect(routedTo("a.test.ts", `const x = "${marker}";`), marker).toBe("integration");
    }
    expect(routedTo("a.test.ts", "const x = 1;")).toBe("unit-pure");
  });

  test("a file named *.integration.test.ts routes to the integration tier whatever it holds", () => {
    expect(routedTo("a.integration.test.ts", "const x = 1;")).toBe("integration");
  });

  test("a marker in a comment routes a file, because grep reads the text and not the syntax", () => {
    expect(routedTo("a.test.ts", withMarker)).toBe("integration");
  });

  test("a claim reads as the first tier word after the label", () => {
    expect(claimedBy(" * CI TIER: integration, like the others.")).toBe("integration");
    expect(claimedBy(" * CI TIER: unit-pure. Hermetic.")).toBe("unit-pure");
    expect(claimedBy(" * CI TIER: runs in the integration tier, not `unit-pure`.")).toBe(
      "integration",
    );
    expect(claimedBy(" * CI TIER: pure.")).toBe("unreadable");
    expect(claimedBy("no claim here")).toBeUndefined();
  });
});

describe("the pure tier has one classifier, used by both gates", () => {
  const deploy = parse(readFileSync(`${ROOT}.github/workflows/deploy-backend.yml`, "utf8")) as {
    jobs: Record<string, Job>;
  };
  const shardScripts = scriptsOf("unit-pure-shard");
  const gateScripts = (deploy.jobs["test-gate-shard"]?.steps ?? []).flatMap((s) =>
    s.run ? [s.run] : [],
  );
  const INLINE_LOOP = /for f in [^;]*\*\.test\.ts/;

  test("test.yml's shard step and deploy-backend's test-gate run the shared script", () => {
    for (const scripts of [shardScripts, gateScripts]) {
      expect(scripts.filter((s) => s.includes("scripts/ci/unit-pure-files.sh")).length).toBe(1);
    }
  });

  test("neither workflow carries an inline classifier loop or a process-substituted list", () => {
    for (const scripts of [shardScripts, gateScripts, scriptsOf("unit-pure")]) {
      for (const script of scripts) {
        expect(script).not.toMatch(INLINE_LOOP);
        expect(script).not.toContain(unitPure.pattern);
        expect(script).not.toContain("< <(scripts/ci/unit-pure-files.sh)");
      }
    }
  });

  test("each guards against an empty list", () => {
    for (const scripts of [shardScripts, gateScripts]) {
      expect(scripts.join("\n")).toMatch(/\$\{#files\[@\]\}" -gt 0/);
    }
  });
});

/**
 * `bun test --shard --timings` cuts the sorted file list into runs of equal summed duration, and it
 * weighs a file the table does not name as almost nothing. When 262 files were missing from the
 * table (#2351), bun piled them into shard 1, which ran 466 of 992 files and twice the time of the
 * lightest shard. So every pure file has a measured duration, and the table names nothing else.
 */
describe("every pure test file has a measured duration in test/unit-pure-timings.json", () => {
  const TABLE = "test/unit-pure-timings.json";
  const table = JSON.parse(readFileSync(`${ROOT}${TABLE}`, "utf8")) as {
    version: unknown;
    files: Record<string, unknown>;
  };
  const pure = files.filter((f) => routedTo(basename(f.path), f.text) === "unit-pure");
  const named = Object.keys(table.files);
  const REFRESH = `refresh ${TABLE} as the note above test.yml's unit-pure-shard job says, or add the file with an estimate in milliseconds`;

  test("the table is the format bun reads, and every entry is a positive whole number of milliseconds", () => {
    expect(table.version).toBe(1);
    for (const [path, ms] of Object.entries(table.files)) {
      expect(Number.isInteger(ms) && (ms as number) > 0, `${path}: ${String(ms)}`).toBe(true);
    }
  });

  test("the classifier's files are found here, so an empty comparison cannot pass", () => {
    expect(pure.length).toBeGreaterThan(500);
  });

  test("no pure file is missing from the table", () => {
    const missing = pure.map((f) => f.path).filter((p) => !(p in table.files));
    expect(missing, REFRESH).toEqual([]);
  });

  test("the table names no file that is not a pure test file", () => {
    const paths = new Set(pure.map((f) => f.path));
    expect(
      named.filter((p) => !paths.has(p)),
      `remove these from ${TABLE}`,
    ).toEqual([]);
  });

  test("both shard matrices balance on the table", () => {
    const deploy = parse(readFileSync(`${ROOT}.github/workflows/deploy-backend.yml`, "utf8")) as {
      jobs: Record<string, Job>;
    };
    const gate = (deploy.jobs["test-gate-shard"]?.steps ?? []).flatMap((s) =>
      s.run ? [s.run] : [],
    );
    for (const scripts of [scriptsOf("unit-pure-shard"), gate]) {
      const run = scripts.find((s) => s.includes("--shard="));
      expect(run).toBeDefined();
      expect(run).toContain(TABLE);
    }
  });

  // #2351: one bun process over a whole shard kept every finished file's memory until the
  // runner ran out. Each matrix runs its shard as two bun parts of a 2N split, one at a time.
  test("both shard matrices run each shard as two bun processes, parts of a 2N split", () => {
    const deploy = parse(readFileSync(`${ROOT}.github/workflows/deploy-backend.yml`, "utf8")) as {
      jobs: Record<string, Job>;
    };
    const gate = (deploy.jobs["test-gate-shard"]?.steps ?? []).flatMap((s) =>
      s.run ? [s.run] : [],
    );
    for (const scripts of [scriptsOf("unit-pure-shard"), gate]) {
      const run = scripts.find((s) => s.includes("--shard=")) ?? "";
      expect(run).toMatch(/^\s*halves=2$/m);
      expect(run).toMatch(/for half in \$\(seq 1 "\$halves"\)/);
      expect(run).toContain("part=$(( (shard - 1) * halves + half ))");
      expect(run).toContain("parts=$(( SHARD_TOTAL * halves ))");
      const shardFlags = [...run.matchAll(/--shard="([^"]*)"/g)].map((m) => m[1]);
      expect(shardFlags).toEqual(["$part/$parts"]);
    }
  });
});

/**
 * The scrub suites balance on test/scrub/timings.json the same way, and the same pile-up
 * follows a file it does not name. Their file set is what `bun run test:scrub` runs: every
 * test file under test/scrub plus the identifier suites the script names.
 */
describe("every scrub suite has a measured duration in test/scrub/timings.json", () => {
  const TABLE = "test/scrub/timings.json";
  const table = JSON.parse(readFileSync(`${ROOT}${TABLE}`, "utf8")) as {
    version: unknown;
    files: Record<string, unknown>;
  };
  const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as {
    scripts: Record<string, string>;
  };
  const script = pkg.scripts["test:scrub"] ?? "";
  const named = script.split(/\s+/).filter((w) => w.endsWith(".test.ts"));
  const scrub = [
    ...readdirSync(`${ROOT}test/scrub`, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".test.ts"))
      .map((f) => `test/scrub/${f}`),
    ...named,
  ].sort();

  test("the suite list is read from test:scrub and the tree, so an empty comparison cannot pass", () => {
    expect(script).toContain("test/scrub");
    expect(named.length).toBeGreaterThan(0);
    expect(scrub.length).toBeGreaterThan(named.length);
  });

  test("every entry is a positive whole number of milliseconds", () => {
    expect(table.version).toBe(1);
    for (const [path, ms] of Object.entries(table.files)) {
      expect(Number.isInteger(ms) && (ms as number) > 0, `${path}: ${String(ms)}`).toBe(true);
    }
  });

  test("no scrub suite is missing from the table, and the table names nothing else", () => {
    const refresh = `refresh ${TABLE} as the note above test.yml's scrub-tools-shard job says, or add the file with an estimate in milliseconds`;
    expect(
      scrub.filter((p) => !(p in table.files)),
      refresh,
    ).toEqual([]);
    expect(
      Object.keys(table.files).filter((p) => !scrub.includes(p)),
      `remove these from ${TABLE}`,
    ).toEqual([]);
  });
});

test("the nemar-process checkout uses the pinned ref", () => {
  const steps = workflow.jobs["unit-pure-shard"]?.steps;
  const pinStepIndex = steps?.findIndex((step) => step.id === "nemar-process-pin") ?? -1;
  const checkoutIndex =
    steps?.findIndex((step) => step.with?.repository === "nemarOrg/nemar-process") ?? -1;

  expect(pinStepIndex).toBeGreaterThanOrEqual(0);
  expect(checkoutIndex).toBeGreaterThan(pinStepIndex);
  expect(steps?.[pinStepIndex]?.run).toContain("test/fixtures/nemar-process-pin.json");
  expect(steps?.[checkoutIndex]?.with?.ref).toBe("${{ steps.nemar-process-pin.outputs.ref }}");
});
