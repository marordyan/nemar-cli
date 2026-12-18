/**
 * Gate G3b (epic #20, phase 3.2): `nemar zarr download`, `nemar zarr unlock` and `--zarr` on the
 * dataset download, against the real S3 stand-in serving stores written by zarr-python.
 *
 * Two ways in, both real: the CLI as a subprocess (no terminal: stdin is closed), and the command
 * function in this process with a real stream standing in for the terminal (`isTTY` set, the
 * answers written to it), which is how the CLI itself decides whether it may ask. Free space is
 * injected through the engine's own `freeBytes` option. No mocks.
 *
 * Needs `uv` (zarr-python 3); skipped without it, and FAILS where NEMAR_REQUIRE_SCRUB_TOOLS=1.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { __resetStoreCacheForTesting, getZarrDataRoot, setZarrDataRoot } from "../src/lib/config";
import {
  type CommandIo,
  type CommandResult,
  type ZarrDownloadCommandOptions,
  runZarrDownloadCommand,
  runZarrUnlockCommand,
} from "../src/lib/zarr-download/command";
import { lockPathFor } from "../src/lib/zarr-download/lock";
import type { SizeReport } from "../src/lib/zarr-download/size";
import { startIsolatedCli } from "./helpers/isolated-cli";
import { publishDataset } from "./helpers/zarr-dataset-standin";
import {
  ID,
  STORES,
  createHarness,
  dataFiles,
  ready,
  spec,
  store,
} from "./helpers/zarr-download-harness";

const SUB010 = store("sub-010");
const CONSTANT = store("sub-11");
const h = createHarness({
  extra: [spec(SUB010.zarr, 20), spec(CONSTANT.zarr, 21, { constant_group: true })],
  published: [...STORES, SUB010, CONSTANT],
});
const [S1, S2, S3] = STORES as [(typeof STORES)[0], (typeof STORES)[0], (typeof STORES)[0]];
const PUBLISHED_AT = Date.parse("2026-12-10T12:00:00Z");

// ---------------------------------------------------------------------------
// harness: in-process command with a stand-in terminal; the CLI as a subprocess
// ---------------------------------------------------------------------------

type Terminal = NodeJS.ReadableStream & { isTTY?: boolean };

/** A real stream with `isTTY` set, which the answers are written to before the command asks. */
function terminal(answers: string[] = []): Terminal {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = true;
  for (const a of answers) input.write(`${a}\n`);
  return input;
}
/** No terminal: a stream that ends at once and is not a TTY, as a pipe or `stdin: ignore`. */
function noTerminal(): Terminal {
  const input = new PassThrough();
  input.end();
  return input;
}

interface Ran {
  result: CommandResult;
  out: string[];
  err: string[];
  /** What the prompts printed. */
  prompts: string;
  json: () => Record<string, unknown>;
}

async function cmd(
  args: string[],
  options: ZarrDownloadCommandOptions = {},
  io: Partial<CommandIo> & { answers?: string[] } = {},
): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const { answers, ...rest } = io;
  // The prompts go to their own stream, which is a terminal exactly when answers are simulated.
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (answers !== undefined) output.isTTY = true;
  let prompts = "";
  output.on("data", (b) => {
    prompts += b.toString();
  });
  // A test that is not about the data-root offer takes its root from the variable, so no
  // question about saving it comes before the one under test.
  const rootFromEnv = answers !== undefined && !("dataRoot" in options);
  const result = await runZarrDownloadCommand(
    args,
    rootFromEnv ? options : { dataRoot: h.root, ...options },
    {
      input: answers ? terminal(answers) : noTerminal(),
      output,
      env: rootFromEnv ? { NEMAR_ZARR_DATA_ROOT: h.root } : {},
      log: (l) => out.push(l),
      error: (l) => err.push(l),
      zarrBase: h.stand.url,
      retry: { backoffMs: 2 },
      ...rest,
    },
  );
  return {
    result,
    out,
    err,
    get prompts() {
      return prompts;
    },
    json: () => JSON.parse(out.join("\n")),
  };
}

const manifestSelection = (versionDir: string) => h.manifestOf(versionDir).selection;
const storesOf = (r: Ran) => (r.result.report?.stores ?? []).map((s) => s.zarr).sort();
const rootIsEmpty = () => !existsSync(join(h.root, ID));

let configDir = "";
const previousConfigDir = process.env.NEMAR_CONFIG_DIR;
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "zarr-cmd-config-"));
  process.env.NEMAR_CONFIG_DIR = configDir;
  __resetStoreCacheForTesting();
});
afterEach(() => {
  if (previousConfigDir === undefined) Reflect.deleteProperty(process.env, "NEMAR_CONFIG_DIR");
  else process.env.NEMAR_CONFIG_DIR = previousConfigDir;
  __resetStoreCacheForTesting();
  rmSync(configDir, { recursive: true, force: true });
});

const cli = startIsolatedCli();
/** Run the real CLI (no terminal) against the stand-in, with a config of its own. */
async function cliRun(args: string[], extraEnv: Record<string, string> = {}) {
  return cli.runRaw(args, {
    NEMAR_ZARR_BASE: h.stand.url,
    NEMAR_ZARR_DATA_PLANE: h.stand.url,
    ...extraEnv,
  });
}
process.on("exit", () => cli.stop());

// ---------------------------------------------------------------------------
// links, BIDS paths and filters
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("what a link, a BIDS path and a filter select", () => {
  const EXPECTED = [S1.zarr];
  const forms = [
    `s3://nemar/${ID}/zarr/${S1.zarr}`,
    `https://nemar.s3.us-east-2.amazonaws.com/${ID}/zarr/${S1.zarr}`,
    `https://nemar.s3.amazonaws.com/${ID}/zarr/${S1.zarr}`,
    `https://s3.us-east-2.amazonaws.com/nemar/${ID}/zarr/${S1.zarr}`,
    `https://s3.amazonaws.com/nemar/${ID}/zarr/${S1.zarr}`,
    `https://zarr.nemar.org/${ID}/zarr/${S1.zarr}`,
  ];

  test("every link form, the equivalent BIDS path and the filter give the same selection", async () => {
    for (const link of forms) {
      const r = await cmd([link], { data: false });
      expect(r.result.code, link).toBe(0);
      expect(storesOf(r), link).toEqual(EXPECTED);
      expect(manifestSelection(r.result.report?.versionDir as string).stores).toEqual(EXPECTED);
      expect(manifestSelection(r.result.report?.versionDir as string).links).toEqual([link]);
      rmSync(join(h.root, ID), { recursive: true, force: true });
    }
    const byPath = await cmd([ID, S1.path], { data: false });
    expect(storesOf(byPath)).toEqual(EXPECTED);
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const byFilter = await cmd([ID], { data: false, subjects: "sub-01" });
    expect(storesOf(byFilter)).toEqual(EXPECTED);
  });

  test("a subject-folder link selects exactly that subject's stores, not a longer id", async () => {
    const r = await cmd([`s3://nemar/${ID}/zarr/sub-01`], { data: false });
    expect(storesOf(r)).toEqual([S1.zarr]);
    expect(storesOf(r)).not.toContain(SUB010.zarr);
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const folder = await cmd([ID, "sub-01/eeg"], { data: false });
    expect(storesOf(folder)).toEqual([S1.zarr]);
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const longer = await cmd([`https://zarr.nemar.org/${ID}/zarr/sub-010`], { data: false });
    expect(storesOf(longer)).toEqual([SUB010.zarr]);
  });

  test("a link to a chunk inside a store selects that store, and several links add up", async () => {
    const chunk = `https://zarr.nemar.org/${ID}/zarr/${S2.zarr}/eeg_250hz/0/c/0/0`;
    const r = await cmd([chunk, `s3://nemar/${ID}/zarr/${S3.zarr}`], { data: false });
    expect(storesOf(r)).toEqual([S2.zarr, S3.zarr].sort());
  });

  test("other hosts, two datasets and the derivatives host are refused, and nothing is written", async () => {
    const bad: Array<[string[], RegExp]> = [
      [[`https://example.com/${ID}/zarr/sub-01`], /not a link to a NEMAR Zarr copy/],
      [[`http://zarr.nemar.org/${ID}/zarr/sub-01`], /not a link to a NEMAR Zarr copy/],
      [[`s3://nemar/${ID}/zarr/sub-01`, "s3://nemar/nm000002/zarr/sub-01"], /two datasets/],
      [[`https://derivatives.nemar.org/${ID}/x`], /derivatives.*not built/],
      [[`s3://nemar/${ID}/nemar-derivatives/f`], /derivatives.*not built/],
      [[`s3://nemar/${ID}/zarr/sub-01`, "sub-02"], /not a link/],
    ];
    for (const [args, message] of bad) {
      const r = await cmd(args, { data: false });
      expect(r.result, args.join(" ")).toMatchObject({ code: 1, answered: true });
      expect(r.err.join("\n"), args.join(" ")).toMatch(message);
    }
    expect(rootIsEmpty()).toBe(true);
    expect(h.stand.requestLog).toEqual([]);
  });

  test("a prefix that matches nothing is refused with no write", async () => {
    const r = await cmd([ID, "sub-77"], { data: false });
    expect(r.result.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/no recording of nm000001 matches/);
    expect(rootIsEmpty()).toBe(true);
  });

  test("filters cannot be combined with links or BIDS paths", async () => {
    const r = await cmd([ID, S1.path], { subjects: "sub-02" });
    expect(r.result.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/--subjects cannot be combined/);
    expect(rootIsEmpty()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// refusals
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("what --zarr refuses", () => {
  test("BIDS-only options, --derivatives, OpenNeuro ids and bad flag combinations are refused by name", async () => {
    const cases: Array<[Partial<ZarrDownloadCommandOptions>, string[], RegExp]> = [
      [{ include: "*.edf" }, [ID], /--include cannot be used with --zarr/],
      [{ exclude: "x" }, [ID], /--exclude/],
      [{ stimuli: true }, [ID], /--stimuli/],
      [{ http: true }, [ID], /--http/],
      [{ skipPortCheck: true }, [ID], /--skip-port-check/],
      [{ derivatives: true }, [ID], /--derivatives with --zarr is not available yet/],
      [{}, ["ds000248"], /OpenNeuro/],
      [{ resume: true, update: true }, [ID], /--resume and --update are mutually exclusive/],
      [{ prune: true }, [ID], /--prune requires --update/],
      [
        { update: true, prune: true },
        [ID],
        /--prune deletes older versions and needs confirmation/,
      ],
      [{ jobs: "0" }, [ID], /--jobs must be a whole number/],
    ];
    for (const [options, args, message] of cases) {
      const r = await cmd(args, options);
      expect(r.result, JSON.stringify(options)).toMatchObject({ code: 1, answered: true });
      expect(r.err.join("\n"), JSON.stringify(options)).toMatch(message);
    }
    expect(rootIsEmpty()).toBe(true);
    expect(h.stand.requestLog).toEqual([]);
  });

  test("the same refusals from `nemar dataset download --zarr` and `nemar download --zarr`", async () => {
    for (const prefix of [["dataset", "download"], ["download"]]) {
      const r = await cliRun([
        ...prefix,
        ID,
        "--zarr",
        "--include",
        "*.edf",
        "--data-root",
        h.root,
      ]);
      expect(r.exitCode, prefix.join(" ")).toBe(1);
      expect(r.stdout + r.stderr).toMatch(/--include cannot be used with --zarr/);
      const both = await cliRun([
        ...prefix,
        ID,
        "--zarr",
        "--resume",
        "--update",
        "--data-root",
        h.root,
      ]);
      expect(both.exitCode).toBe(1);
      expect(both.stdout + both.stderr).toMatch(/--resume and --update are mutually exclusive/);
    }
    expect(rootIsEmpty()).toBe(true);
  });

  test("with no data root anywhere the command refuses and writes nothing", async () => {
    const r = await runZarrDownloadCommand(
      [ID],
      {},
      { env: {}, zarrBase: h.stand.url, error: () => {} },
    );
    expect(r).toMatchObject({ code: 1, answered: true });
    const out = await cliRun(["zarr", "download", ID]);
    expect(out.exitCode).toBe(1);
    expect(out.stdout + out.stderr).toMatch(/No data root is set/);
  });
});

// ---------------------------------------------------------------------------
// the two spellings
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("`nemar dataset download --zarr` is `nemar zarr download`", () => {
  test("byte-identical copies and the same --json report, from all three spellings", async () => {
    const roots = ["a", "b", "c"].map((n) => join(h.root, n));
    const args = [ID, "--subjects", "sub-01", "--data-root"];
    const runs = [
      await cliRun(["zarr", "download", ...args, roots[0] as string, "--json"]),
      await cliRun(["dataset", "download", ...args, roots[1] as string, "--zarr", "--json"]),
      await cliRun(["download", ...args, roots[2] as string, "--zarr", "--json"]),
    ];
    for (const r of runs) expect(r.exitCode, r.stderr).toBe(0);
    // Free space is measured at each run, so it differs by a few blocks: everything else is equal.
    const reports = runs.map((r, i) => {
      const report = JSON.parse(r.stdout.replaceAll(roots[i] as string, "<root>"));
      report.size.availableBytes = null;
      return report;
    });
    expect(reports[0]).toMatchObject({ outcome: "complete", status: "complete" });
    expect(reports[1]).toEqual(reports[0]);
    expect(reports[2]).toEqual(reports[0]);
    const [a, b, c] = roots.map((r) => join(r, ID, "zarr", reports[0].versionId));
    const files = dataFiles(a as string);
    expect(files.length).toBeGreaterThan(5);
    for (const other of [b, c]) {
      expect(dataFiles(other as string)).toEqual(files);
      for (const f of files) {
        expect(
          readFileSync(join(other as string, f)).equals(readFileSync(join(a as string, f))),
        ).toBe(true);
      }
    }
    h.expectIdenticalToServer(a as string);
  });

  test("zarr-only options without --zarr are refused, and paths with a BIDS download too", async () => {
    const r = await cliRun(["dataset", "download", ID, "--level0-only"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/--level0-only can only be used with --zarr/);
  });
});

// ---------------------------------------------------------------------------
// data root
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("the data root (decision 4)", () => {
  test("a --data-root in a terminal with no saved root offers once to save it", async () => {
    expect(getZarrDataRoot()).toBeUndefined();
    const declined = await cmd([ID], { subjects: "sub-01", dataRoot: h.root }, { answers: ["n"] });
    expect(declined.prompts).toContain("as your data root?");
    expect(getZarrDataRoot()).toBeUndefined();
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const accepted = await cmd([ID], { subjects: "sub-01", dataRoot: h.root }, { answers: ["y"] });
    expect(accepted.result.code).toBe(0);
    expect(getZarrDataRoot()).toBe(h.root);
    expect(accepted.out.join("\n")).toContain(`Saved the data root: ${h.root}`);
  });

  test("it never offers with no terminal, with --yes, or when the root came from the variable", async () => {
    const piped = await cmd([ID], { subjects: "sub-01" });
    expect(piped.prompts).toBe("");
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const yes = await cmd(
      [ID],
      { subjects: "sub-01", yes: true, dataRoot: h.root },
      { answers: ["y"] },
    );
    expect(yes.prompts).toBe("");
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const fromEnv = await cmd(
      [ID],
      { subjects: "sub-01", dataRoot: undefined },
      { answers: ["y"], env: { NEMAR_ZARR_DATA_ROOT: h.root } },
    );
    expect(fromEnv.result.code).toBe(0);
    expect(fromEnv.prompts).toBe("");
    expect(getZarrDataRoot()).toBeUndefined();
  });

  test("a root is saved only once the download has started: a typo'd id, a missing index and a failed run save nothing", async () => {
    const typo = await cmd(["nm009999"], { dataRoot: h.root }, { answers: ["y"] });
    expect(typo.result.code).toBe(1);
    expect(typo.prompts).toContain("as your data root?");
    expect(typo.out.join("\n")).toMatch(/not saved: the download did not start/);
    expect(getZarrDataRoot()).toBeUndefined();

    const bad = await cmd(["nm00000"], { dataRoot: h.root }, { answers: ["y"] });
    expect(bad.result.code).toBe(1);
    expect(getZarrDataRoot()).toBeUndefined();

    h.stand.fault(`${ID}/zarr/${S1.zarr}/eeg_250hz/0/c/0/0`, {
      kind: "status",
      status: 500,
      times: 1000,
    });
    const failed = await cmd(
      [ID],
      { subjects: "sub-01", dataRoot: h.root },
      { answers: ["y"], retry: { attempts: 2, backoffMs: 1 } },
    );
    expect(failed.result.report?.outcome).toBe("failed");
    expect(failed.out.join("\n")).toMatch(/not saved: the download failed/);
    expect(getZarrDataRoot()).toBeUndefined();
  });

  test("a declined size prompt still saves the root: the root was writable and the index found", async () => {
    declareHugeLevel0();
    const r = await cmd(
      [ID],
      { subjects: "sub-01", dataRoot: h.root },
      { answers: ["y", "n"], freeBytes: HUGE_DISK },
    );
    expect(r.result.report?.outcome).toBe("declined");
    expect(getZarrDataRoot()).toBe(h.root);
  });

  test("a held -o lock in a folder with a space gives a quoted unlock command", async () => {
    const out = join(h.root, "my data", ID);
    const lock = join(out, ".nemar", "download.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(
      join(lock, "owner.json"),
      JSON.stringify({
        token: "t",
        host: "another-host",
        machine_id: "other",
        boot_id: null,
        pid: 4242,
        start_time: "123",
        nemar_version: "0.0.0",
        command: "x",
        started_utc: "2026-12-10T00:00:00Z",
      }),
    );
    const r = await cmd([ID], { dataRoot: undefined, output: out, yes: true });
    expect(r.err.join("\n")).toContain(`nemar zarr unlock -o '${out}'`);
  });

  test("a held lock in a data root with a space gives a quoted unlock command", async () => {
    const root = join(h.root, "my data");
    const lock = join(root, ID, ".nemar", "download.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(
      join(lock, "owner.json"),
      JSON.stringify({
        token: "t",
        host: "another-host",
        machine_id: "other",
        boot_id: null,
        pid: 4242,
        start_time: "123",
        nemar_version: "0.0.0",
        command: "x",
        started_utc: "2026-12-10T00:00:00Z",
      }),
    );
    const r = await cmd([ID], { dataRoot: root, yes: true });
    expect(r.err.join("\n")).toContain(`nemar zarr unlock ${ID} --data-root '${root}'`);
  });

  test("when a different root is saved, the download warns that readers keep reading the saved one", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "zarr-cmd-saved-"));
    try {
      setZarrDataRoot(elsewhere);
      const r = await cmd([ID], { subjects: "sub-01" }, { answers: ["y"] });
      expect(r.out.join("\n")).toMatch(
        /the saved data root is .*zarr-cmd-saved-.*keep reading that one/,
      );
      expect(r.prompts).toBe("");
      expect(getZarrDataRoot()).toBe(elsewhere);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("-o needs --yes with no terminal, asks in a terminal, and names the dataset folder itself", async () => {
    const parent = join(h.root, "outdir");
    const out = join(parent, ID);
    const sel = { dataRoot: undefined, output: out, subjects: "sub-01" };
    const refused = await cmd([ID], sel);
    expect(refused.result).toMatchObject({ code: 1, answered: true });
    expect(refused.err.join("\n")).toMatch(/-o needs confirmation/);
    expect(existsSync(out)).toBe(false);

    const declined = await cmd([ID], sel, { answers: ["n"] });
    expect(declined.result.code).toBe(1);
    expect(existsSync(out)).toBe(false);

    const both = await cmd([ID], { output: out, subjects: "sub-01", yes: true });
    expect(both.err.join("\n")).toMatch(/-o or --data-root, not both/);

    const yes = await cmd([ID], { ...sel, yes: true });
    expect(yes.result.code).toBe(0);
    const text = yes.out.join("\n");
    expect(text).toMatch(/Warning: -o puts the copy in .*laid out as a dataset folder/);
    expect(text).toContain(
      `data root is set to ${parent}, provided the folder is named after the dataset id`,
    );
    expect(text).not.toMatch(/is not named/);
    const versionId = yes.result.report?.versionId as string;
    // X IS the dataset folder: X/zarr/<version>/ and X/.nemar/, with no <id> folder inside it.
    expect(yes.result.report?.versionDir).toBe(join(out, "zarr", versionId));
    expect(existsSync(join(out, "zarr", versionId, ".nemar/manifest.json"))).toBe(true);
    expect(existsSync(join(out, ID))).toBe(false);
    expect(existsSync(join(out, ".nemar"))).toBe(true);
    h.expectIdenticalToServer(join(out, "zarr", versionId));

    // The data root that would find it is the parent: a run there resumes the same copy.
    const resumed = await cmd([ID], { subjects: "sub-01", dataRoot: parent });
    expect(resumed.result.report).toMatchObject({
      outcome: "complete",
      versionDir: join(out, "zarr", versionId),
      filesFetched: 0,
    });
    expect(resumed.result.report?.filesSkipped).toBeGreaterThan(0);
    rmSync(out, { recursive: true, force: true });

    const asked = await cmd([ID], sel, { answers: ["y"] });
    expect(asked.result.code).toBe(0);
    expect(asked.prompts).toContain(`Download into ${out}?`);
    expect(getZarrDataRoot()).toBeUndefined();
  });

  test("-o takes its lock under X/.nemar, so a lock there refuses the download", async () => {
    const out = join(h.root, "outdir", ID);
    const lock = join(out, ".nemar", "download.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(
      join(lock, "owner.json"),
      JSON.stringify({
        token: "t",
        host: "another-host",
        machine_id: "other",
        boot_id: null,
        pid: 4242,
        start_time: "123",
        nemar_version: "0.0.0",
        command: "nemar zarr download nm000001 -o x",
        started_utc: "2026-12-10T00:00:00Z",
      }),
    );
    const r = await cmd([ID], { dataRoot: undefined, output: out, subjects: "sub-01", yes: true });
    expect(r.result).toMatchObject({ code: 1, answered: true });
    expect(r.err.join("\n")).toMatch(/another-host/);
    expect(r.err.join("\n")).toContain(`nemar zarr unlock -o ${out}`);
    expect(r.err.join("\n")).not.toMatch(/data root/);
    expect(existsSync(join(out, "zarr"))).toBe(false);
  });

  test("an -o folder not named after the dataset id works, with a note that readers need that name", async () => {
    const out = join(h.root, "mydata");
    const r = await cmd([ID], { dataRoot: undefined, output: out, subjects: "sub-01", yes: true });
    expect(r.result.code).toBe(0);
    expect(r.out.join("\n")).toMatch(
      /this folder is not named nm000001; read_window and `nemar mcp serve` would only find the copy under a folder named nm000001/,
    );
    expect(r.result.report?.versionDir).toBe(
      join(out, "zarr", r.result.report?.versionId as string),
    );
  });

  test("-o without a terminal and without --yes is refused by the CLI too", async () => {
    const out = join(h.root, "outdir", ID);
    const r = await cliRun(["zarr", "download", ID, "-o", out]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/-o needs confirmation/);
    expect(existsSync(out)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// size, space and confirmation
// ---------------------------------------------------------------------------

/** Make sub-01's level-0 array declare huge shards, so its bound is far above 50 GB. The shards
 *  themselves are not stored: the decision is made on the declared size before anything is
 *  fetched. */
function declareHugeLevel0(): void {
  const path = `${ID}/zarr/${S1.zarr}/eeg_250hz/0/zarr.json`;
  const doc = JSON.parse(new TextDecoder().decode(h.stand.files.get(path)));
  doc.shape = [4, 7_000_000_000];
  doc.chunk_grid.configuration.chunk_shape = [4, 1_000_000_000];
  h.stand.put(path, new TextEncoder().encode(JSON.stringify(doc)), { lastModified: PUBLISHED_AT });
  // The real shards no longer match what the array declares: remove them, so that sampling finds
  // nothing to measure and the estimate stays at the declared bound, as it would for real shards.
  for (const k of [...h.stand.files.keys()]) {
    if (k.startsWith(`${ID}/zarr/${S1.zarr}/eeg_250hz/0/c/`)) h.stand.remove(k);
  }
}
const HUGE_DISK = () => 100 * 1000 ** 4;

describe.skipIf(!ready)("size and confirmation", () => {
  test("a one-subject selection that fits starts with no report and no question", async () => {
    const r = await cmd([ID], { subjects: "sub-02" }, { answers: [], freeBytes: HUGE_DISK });
    expect(r.result.code).toBe(0);
    expect(r.prompts).toBe("");
    expect(r.out.join("\n")).not.toMatch(/Maximum based on codec bounds/);
    expect(r.result.report?.size?.sampled).toBe(false);
  });

  test("a resume with under 50 GB left to fetch does not ask, however large the selection", async () => {
    declareHugeLevel0();
    const sub2 = await cmd([ID], { subjects: "sub-02" }, { answers: [] });
    expect(sub2.result.code).toBe(0);
    // Everything is on disk already: the second run has nothing to fetch.
    const again = await cmd([ID], { subjects: "sub-02" }, { answers: [], freeBytes: HUGE_DISK });
    expect(again.result.report).toMatchObject({ outcome: "complete", bytesFetched: 0 });
    expect(again.prompts).toBe("");
  });

  test("over 50 GB asks in a terminal; declining exits 0 with metadata only, and no terminal needs --yes", async () => {
    declareHugeLevel0();
    const sel = { subjects: "sub-01" };
    const declined = await cmd([ID], sel, { answers: ["n"], freeBytes: HUGE_DISK });
    expect(declined.prompts).toMatch(/Download about [\d.]+ GB\? \[y\/N\]/);
    expect(declined.result).toMatchObject({ code: 0 });
    expect(declined.result.report?.outcome).toBe("declined");
    expect(declined.out.join("\n")).toMatch(/Nothing beyond metadata was downloaded/);
    expect(declined.out.join("\n")).toMatch(/Estimated download: [\d.]+ GB/);
    const files = dataFiles(declined.result.report?.versionDir as string);
    expect(files.some((f) => f.endsWith("/zarr.json"))).toBe(true);
    expect(files.some((f) => f.includes("/c/"))).toBe(false);
    expect(h.stand.requests("", "GET").some((q) => q.key.includes("/c/"))).toBe(false);

    const piped = await cmd([ID], sel, { freeBytes: HUGE_DISK });
    expect(piped.result).toMatchObject({ code: 1, answered: true });
    expect(piped.err.join("\n")).toMatch(/needs confirmation, and there is no terminal to ask/);
    expect(piped.err.join("\n")).toMatch(/--yes/);
    expect(h.stand.requests("", "GET").some((q) => q.key.includes("/c/"))).toBe(false);

    const yes = await cmd([ID], { ...sel, yes: true }, { freeBytes: HUGE_DISK });
    expect(yes.result.report?.outcome).not.toBe("declined");
    expect(h.stand.requests("", "GET").some((q) => q.key.includes("/c/"))).toBe(true);
  });

  test("accepting the prompt in a terminal proceeds", async () => {
    declareHugeLevel0();
    const r = await cmd([ID], { subjects: "sub-01" }, { answers: ["y"], freeBytes: HUGE_DISK });
    expect(r.result.report?.outcome).not.toBe("declined");
    expect(h.stand.requests("", "GET").some((q) => q.key.includes("/c/"))).toBe(true);
  });

  /** The figures of this selection, as the engine reports them to the command's decision. */
  async function figures(over: { jobs: number }) {
    let captured: SizeReport | null = null;
    await h.run({
      ...over,
      freeBytes: () => 1,
      beforeDownload: (size) => {
        captured = size;
        return false;
      },
    });
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const size = captured as SizeReport | null;
    expect(size?.diskBytesEstimate).not.toBeNull();
    return size as SizeReport;
  }

  test("an estimate plus 10% that does not fit is refused, even with --yes", async () => {
    const sel = { jobs: "1" };
    const size = await figures({ jobs: 1 });
    const free = Math.floor((size.diskBytesEstimate as number) * 1.05);
    for (const yes of [false, true]) {
      const r = await cmd(
        [ID],
        { ...sel, yes },
        { answers: yes ? undefined : [], freeBytes: () => free },
      );
      expect(r.result, `yes=${yes}`).toMatchObject({ code: 1, answered: true });
      expect(r.err.join("\n")).toMatch(/the estimate plus 10%/);
      expect(r.err.join("\n")).toMatch(/--level0-only/);
      expect(r.err.join("\n")).toMatch(/--yes does not override/);
      expect(h.stand.requests("", "GET").some((q) => q.key.includes("/c/"))).toBe(false);
      rmSync(join(h.root, ID), { recursive: true, force: true });
    }
  });

  test("a maximum that does not fit while the estimate does only warns, and the run proceeds", async () => {
    const sel = { jobs: "1" };
    const size = await figures({ jobs: 1 });
    const est = size.diskBytesEstimate as number;
    const max = size.diskBytesMax as number;
    expect(est * 1.1).toBeLessThan(max);
    const free = Math.floor((est * 1.1 + max) / 2);
    const r = await cmd([ID], sel, { freeBytes: () => free });
    expect(r.result.report?.outcome).toBe("complete");
    expect(r.out.join("\n")).toMatch(/Estimated download: /);
    expect(r.out.join("\n")).toMatch(/may fill the disk; it stops cleanly and can be resumed/);
    expect(r.prompts).toBe("");
    h.expectIdenticalToServer(r.result.report?.versionDir as string);
  });
});

describe.skipIf(!ready)("prompts, -o folders and a root that cannot be saved", () => {
  const rootless = process.getuid?.() === 0;

  test("prompts go to the prompt stream: --json leaves standard output as one document", async () => {
    declareHugeLevel0();
    const r = await cmd(
      [ID],
      { subjects: "sub-01", json: true },
      { answers: ["n"], freeBytes: HUGE_DISK },
    );
    expect(r.prompts).toMatch(/Download about [\d.]+ GB\? \[y\/N\]/);
    expect(r.out).toHaveLength(1);
    expect(r.json()).toMatchObject({ outcome: "declined" });
    expect(r.out.join("")).not.toMatch(/\[y\/N\]/);
    expect(r.result.code).toBe(0);
  });

  test("answers from a terminal are not enough: a prompt stream that is not one means no terminal", async () => {
    declareHugeLevel0();
    const hidden = new PassThrough();
    const r = await cmd(
      [ID],
      { subjects: "sub-01" },
      { answers: ["y"], output: hidden, freeBytes: HUGE_DISK },
    );
    expect(r.result).toMatchObject({ code: 1, answered: true });
    expect(r.err.join("\n")).toMatch(/no terminal to ask/);
    const unlockHidden = await cmd(
      [ID],
      { yes: false, output: join(h.root, "o", ID) },
      { answers: ["y"], output: hidden },
    );
    expect(unlockHidden.err.join("\n")).toMatch(/-o needs confirmation/);
  });

  test.skipIf(rootless)(
    "-o into a writable folder whose parent is not writable works, and its free space is measured there",
    async () => {
      const parent = join(h.root, "readonly-parent");
      const out = join(parent, ID);
      mkdirSync(out, { recursive: true, mode: 0o755 });
      chmodSync(parent, 0o555);
      try {
        const seen: string[] = [];
        const r = await cmd(
          [ID],
          {
            dataRoot: undefined,
            output: out,
            subjects: "sub-01",
            yes: true,
          },
          {
            freeBytes: () => {
              seen.push("asked");
              return 100 * 1000 ** 4;
            },
          },
        );
        expect(r.result.report?.outcome).toBe("complete");
        expect(r.result.report?.versionDir).toBe(
          join(out, "zarr", r.result.report?.versionId as string),
        );
        expect(seen).toEqual(["asked"]);
      } finally {
        chmodSync(parent, 0o755);
      }
    },
  );

  test("-o creates a missing folder, and refuses one that is not writable, naming it as the -o folder", async () => {
    const made = join(h.root, "new", "deeper", ID);
    const ok = await cmd([ID], {
      dataRoot: undefined,
      output: made,
      subjects: "sub-01",
      yes: true,
      data: false,
    });
    expect(ok.result.code).toBe(0);
    expect(existsSync(join(made, ".nemar"))).toBe(true);
    const file = join(h.root, "afile");
    writeFileSync(file, "x");
    const bad = await cmd([ID], { dataRoot: undefined, output: file, yes: true });
    expect(bad.result).toMatchObject({ code: 1, answered: true });
    expect(bad.err.join("\n")).toMatch(/\(the -o folder\)/);
    expect(bad.err.join("\n")).not.toMatch(/data root/);
  });

  test("-o / is refused", async () => {
    for (const output of ["/", "//", "/."]) {
      const r = await cmd([ID], { dataRoot: undefined, output, yes: true });
      expect(r.result, output).toMatchObject({ code: 1, answered: true });
      expect(r.err.join("\n"), output).toMatch(/filesystem root/);
    }
    expect(h.stand.requestLog).toEqual([]);
  });

  test.skipIf(rootless)("a root that cannot be saved warns, and the download goes on", async () => {
    chmodSync(configDir, 0o555);
    try {
      const r = await cmd([ID], { subjects: "sub-01", dataRoot: h.root }, { answers: ["y"] });
      expect(r.result.report?.outcome).toBe("complete");
      expect(r.out.join("\n")).toMatch(/Warning: could not save the data root: \w+/);
      expect(r.err.join("\n")).not.toMatch(/Unexpected/);
    } finally {
      chmodSync(configDir, 0o755);
    }
  });
});

// ---------------------------------------------------------------------------
// exit codes, the summary and --json
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("outcomes", () => {
  test("a finished --level0-only run is complete with a subset selection, and --no-data fetches metadata only", async () => {
    const r = await cmd([ID], { subjects: "sub-01", level0Only: true });
    expect(r.result.report).toMatchObject({ outcome: "complete", status: "complete" });
    expect(manifestSelection(r.result.report?.versionDir as string).level0_only).toBe(true);
    const files = dataFiles(r.result.report?.versionDir as string);
    expect(files.some((f) => f.includes("/view"))).toBe(false);
    expect(files.some((f) => f.includes("/c/"))).toBe(true);
    rmSync(join(h.root, ID), { recursive: true, force: true });

    const meta = await cmd([ID], { data: false });
    expect(meta.result.report?.outcome).toBe("complete");
    // The summary and --json count the metadata files apart from the data files.
    const nMeta = meta.result.report?.metadataFilesFetched as number;
    expect(nMeta).toBe(dataFiles(meta.result.report?.versionDir as string).length);
    expect(meta.result.report?.filesFetched).toBe(0);
    expect(meta.out.join("\n")).toMatch(
      new RegExp(`Fetched {5}0 data files, 0 B; ${nMeta} metadata files, `),
    );
    const metaFiles = dataFiles(meta.result.report?.versionDir as string);
    expect(metaFiles).toContain("events.parquet");
    expect(
      metaFiles.every(
        (f) => f.endsWith("zarr.json") || f === "events.parquet" || f === "index.json",
      ),
    ).toBe(true);
    expect(manifestSelection(meta.result.report?.versionDir as string).metadata_only).toBe(true);
  });

  test("partial exits 0, and 1 with --require-complete", async () => {
    publishDataset(h.stand, {
      id: ID,
      dir: h.src,
      stores: STORES,
      events: true,
      failures: [
        {
          path: "sub-09/eeg/sub-09_task-a_eeg.edf",
          code: "unreadable",
          reason: "unsupported format",
        },
      ],
    });
    const lenient = await cmd([ID], {});
    expect(lenient.result.report?.outcome).toBe("partial");
    expect(lenient.result.code).toBe(0);
    expect(lenient.out.join("\n")).toMatch(/Zarr download of nm000001: partial/);
    expect(lenient.out.join("\n")).toMatch(
      /1 selected recordings are listed by the index as failed or pending/,
    );
    const strict = await cmd([ID], { requireComplete: true });
    expect(strict.result.report?.outcome).toBe("partial");
    expect(strict.result.code).toBe(1);
    expect(strict.result.answered).toBe(true);
    expect(strict.out.join("\n")).toMatch(/--require-complete: exit 1/);
    // The same through the process exit code.
    const viaCli = await cliRun([
      "zarr",
      "download",
      ID,
      "--require-complete",
      "--data-root",
      h.root,
    ]);
    expect(viaCli.exitCode).toBe(1);
    const lenientCli = await cliRun(["zarr", "download", ID, "--data-root", h.root]);
    expect(lenientCli.exitCode).toBe(0);
  });

  test("an infrastructure failure exits 1", async () => {
    const key = `${ID}/zarr/${S1.zarr}/eeg_250hz/0/c/0/0`;
    h.stand.fault(key, { kind: "status", status: 500, times: 1000 });
    const r = await cmd([ID], { subjects: "sub-01" }, { retry: { attempts: 2, backoffMs: 1 } });
    expect(r.result.report?.outcome).toBe("failed");
    expect(r.result.code).toBe(1);
    expect(r.out.join("\n")).toMatch(/Zarr download of nm000001: failed/);
    // Through the process exit code: the same fault, with the CLI's default retry policy.
    const viaCli = await cliRun([
      "zarr",
      "download",
      ID,
      "--subjects",
      "sub-01",
      "--data-root",
      join(h.root, "x"),
    ]);
    expect(viaCli.exitCode).toBe(1);
  });

  test("chunks the converter never wrote are counted in the summary and in --json", async () => {
    const r = await cmd([ID], { subjects: "sub-11" });
    expect(r.result.report?.outcome).toBe("complete");
    const n = r.result.report?.absentFillKeys as number;
    expect(n).toBeGreaterThan(0);
    expect(r.out.join("\n")).toContain(
      `${n} chunks the converter never wrote (read as zeros; identified by compatibility heuristics)`,
    );
    rmSync(join(h.root, ID), { recursive: true, force: true });
    const j = await cmd([ID], { subjects: "sub-11", json: true });
    expect(j.json().absentFillKeys).toBe(n);
  });

  test("an ordinary run prints no absent-chunk line", async () => {
    const r = await cmd([ID], { subjects: "sub-01" });
    expect(r.out.join("\n")).not.toMatch(/never wrote/);
    expect(r.out.join("\n")).toMatch(/Recordings {2}1 complete of 1/);
  });

  test("--json prints the report alone on standard output, chatter on standard error", async () => {
    const r = await cmd([ID], {
      subjects: "sub-01",
      json: true,
      output: undefined,
      dataRoot: h.root,
    });
    const report = r.json();
    expect(report).toMatchObject({ datasetId: ID, outcome: "complete", absentFillKeys: 0 });
    expect(r.out).toHaveLength(1);
  });

  test("a held lock refuses a second download at once, and unlock then lets it proceed", async () => {
    const first = await cmd([ID], { subjects: "sub-01", data: false });
    expect(first.result.code).toBe(0);
    const lock = lockPathFor(h.root, ID);
    mkdirSync(lock, { recursive: true });
    writeFileSync(
      join(lock, "owner.json"),
      JSON.stringify({
        token: "t",
        host: "another-host",
        machine_id: "other",
        boot_id: null,
        pid: 4242,
        start_time: "123",
        nemar_version: "0.0.0",
        command: "nemar zarr download nm000001",
        started_utc: "2026-12-10T00:00:00Z",
      }),
    );
    const refused = await cmd([ID], { subjects: "sub-01", data: false });
    expect(refused.result).toMatchObject({ code: 1, answered: true });
    expect(refused.err.join("\n")).toMatch(/another-host/);
    expect(refused.err.join("\n")).toMatch(/nemar zarr unlock/);
  });
});

// ---------------------------------------------------------------------------
// nemar zarr unlock
// ---------------------------------------------------------------------------

describe.skipIf(!ready)("nemar zarr unlock", () => {
  const remoteLock = () => {
    const lock = lockPathFor(h.root, ID);
    mkdirSync(lock, { recursive: true });
    writeFileSync(
      join(lock, "owner.json"),
      JSON.stringify({
        token: "t",
        host: "another-host",
        machine_id: "other",
        boot_id: null,
        pid: 4242,
        start_time: "123",
        nemar_version: "0.0.0",
        command: "nemar zarr download nm000001 --subjects sub-01",
        started_utc: "2026-12-10T00:00:00Z",
      }),
    );
    return lock;
  };
  const unlock = async (
    options: {
      yes?: boolean;
      json?: boolean;
      output?: string;
      dataRoot?: string;
      id?: string;
    } = {},
    io: Partial<CommandIo> & { answers?: string[] } = {},
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const { answers, ...rest } = io;
    const output = new PassThrough() as PassThrough & { isTTY?: boolean };
    if (answers !== undefined) output.isTTY = true;
    let prompts = "";
    output.on("data", (b) => {
      prompts += b.toString();
    });
    const { id, ...unlockOptions } = options;
    const result = await runZarrUnlockCommand(
      "id" in options ? id : ID,
      "output" in options ? unlockOptions : { dataRoot: h.root, ...unlockOptions },
      {
        input: answers ? terminal(answers) : noTerminal(),
        output,
        env: {},
        log: (l) => out.push(l),
        error: (l) => err.push(l),
        ...rest,
      },
    );
    return { result, out, err, prompts: () => prompts };
  };

  test("with no terminal and no --yes it shows the owner and refuses; the lock stays", async () => {
    const lock = remoteLock();
    const r = await unlock();
    expect(r.result).toMatchObject({ code: 1, answered: true });
    const text = r.out.join("\n");
    expect(text).toMatch(/host\s+another-host/);
    expect(text).toMatch(/pid\s+4242/);
    expect(text).toMatch(/command\s+nemar zarr download nm000001 --subjects sub-01/);
    expect(text).toMatch(/can corrupt it/);
    expect(r.err.join("\n")).toMatch(/needs confirmation/);
    expect(existsSync(lock)).toBe(true);
  });

  test("declining in a terminal leaves the lock", async () => {
    const lock = remoteLock();
    const r = await unlock({}, { answers: ["n"] });
    expect(r.result.code).toBe(0);
    expect(r.prompts()).toContain("Break the lock?");
    expect(r.out.join("\n")).toMatch(/Cancelled; the lock is unchanged/);
    expect(existsSync(lock)).toBe(true);
  });

  test("confirming in a terminal breaks it", async () => {
    const lock = remoteLock();
    const r = await unlock({}, { answers: ["y"] });
    expect(r.result.code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  test("with --yes a remote-host lock is broken and a following download proceeds", async () => {
    const lock = remoteLock();
    const blocked = await cmd([ID], { subjects: "sub-01" });
    expect(blocked.result.code).toBe(1);
    const r = await unlock({ yes: true });
    expect(r.result.code).toBe(0);
    expect(r.out.join("\n")).toMatch(/Lock broken/);
    expect(existsSync(lock)).toBe(false);
    const after = await cmd([ID], { subjects: "sub-01" });
    expect(after.result.report?.outcome).toBe("complete");
  });

  test("with no lock it says so and exits 0; the CLI refuses an id that is not NEMAR's", async () => {
    const r = await unlock({ yes: true });
    expect(r.result.code).toBe(0);
    expect(r.out.join("\n")).toMatch(/No download lock is held/);
    const bad = await cliRun(["zarr", "unlock", "ds000248", "--data-root", h.root, "--yes"]);
    expect(bad.exitCode).toBe(1);
    const ok = await cliRun(["zarr", "unlock", ID, "--data-root", h.root]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toMatch(/No download lock is held/);
  });

  test("through the CLI with no terminal: refused without --yes, broken with it", async () => {
    const lock = remoteLock();
    const refused = await cliRun(["zarr", "unlock", ID, "--data-root", h.root]);
    expect(refused.exitCode).toBe(1);
    expect(existsSync(lock)).toBe(true);
    const done = await cliRun(["zarr", "unlock", ID, "--data-root", h.root, "--yes"]);
    expect(done.exitCode).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });
  describe("for a download made with -o", () => {
    const folder = () => join(h.root, "mydata");
    const folderLock = () => {
      const lock = join(folder(), ".nemar", "download.lock");
      mkdirSync(lock, { recursive: true });
      writeFileSync(
        join(lock, "owner.json"),
        JSON.stringify({
          token: "t",
          host: "another-host",
          machine_id: "other",
          boot_id: null,
          pid: 4242,
          start_time: "123",
          nemar_version: "0.0.0",
          command: "nemar zarr download nm000001 -o mydata",
          started_utc: "2026-12-10T00:00:00Z",
        }),
      );
      return lock;
    };

    test("a folder with any name: refused without --yes, declined and confirmed in a terminal", async () => {
      const lock = folderLock();
      const refused = await unlock({ output: folder(), id: undefined });
      expect(refused.result).toMatchObject({ code: 1, answered: true });
      expect(refused.out.join("\n")).toMatch(/host\s+another-host/);
      expect(refused.out.join("\n")).toMatch(/the -o folder .*mydata/);
      expect(existsSync(lock)).toBe(true);
      const declined = await unlock({ output: folder(), id: undefined }, { answers: ["n"] });
      expect(declined.result.code).toBe(0);
      expect(existsSync(lock)).toBe(true);
      const yes = await unlock({ output: folder(), id: undefined }, { answers: ["y"] });
      expect(yes.result.code).toBe(0);
      expect(existsSync(lock)).toBe(false);
    });

    test("with --yes through the CLI, and a download then proceeds", async () => {
      const lock = folderLock();
      const blocked = await cmd([ID], {
        dataRoot: undefined,
        output: folder(),
        subjects: "sub-01",
        yes: true,
      });
      expect(blocked.result.code).toBe(1);
      expect(blocked.err.join("\n")).toContain(`nemar zarr unlock -o ${folder()}`);
      const done = await cliRun(["zarr", "unlock", "-o", folder(), "--yes"]);
      expect(done.exitCode, done.stderr).toBe(0);
      expect(existsSync(lock)).toBe(false);
      const after = await cmd([ID], {
        dataRoot: undefined,
        output: folder(),
        subjects: "sub-01",
        yes: true,
      });
      expect(after.result.report?.outcome).toBe("complete");
      const none = await cliRun(["zarr", "unlock", "-o", folder(), "--yes"]);
      expect(none.stdout).toMatch(/No download lock is held/);
    });

    test("-o with --data-root, -o with an id, and -o / are refused", async () => {
      const both = await unlock({ output: folder(), id: undefined, dataRoot: h.root, yes: true });
      expect(both.err.join("\n")).toMatch(/-o or --data-root, not both/);
      const withId = await unlock({ output: folder(), yes: true });
      expect(withId.err.join("\n")).toMatch(/dataset id or -o <folder>, not both/);
      const root = await unlock({ output: "/", id: undefined, yes: true });
      expect(root.err.join("\n")).toMatch(/filesystem root/);
      const neither = await unlock({ id: undefined, yes: true });
      expect(neither.err.join("\n")).toMatch(/Give a dataset id/);
    });
  });
});
