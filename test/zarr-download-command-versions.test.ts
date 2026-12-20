/**
 * Gate G3c at the command (epic #20, phase 3.3): `--resume`, `--update`, `--prune`,
 * `--verify-local` and `--verify-remote` on `nemar zarr download` and on both spellings of
 * `--zarr`, the confirmation of `--prune`, `-o` as the dataset folder, and one JSON document on
 * standard output.
 *
 * The CLI as a subprocess (no terminal), and the command function with a real stream standing in
 * for the terminal (`isTTY` set, answers written to it). No mocks; needs `uv`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { __resetStoreCacheForTesting } from "../src/lib/config";
import {
  type CommandIo,
  type ZarrDownloadCommandOptions,
  runZarrDownloadCommand,
} from "../src/lib/zarr-download/command";
import { startIsolatedCli } from "./helpers/isolated-cli";
import { ID, STORES, createHarness, dataFiles, ready } from "./helpers/zarr-download-harness";
import { reconvert } from "./helpers/zarr-versions";

const h = createHarness();
const [S1, S2] = STORES as [(typeof STORES)[0], (typeof STORES)[0]];

let configDir = "";
const previousConfigDir = process.env.NEMAR_CONFIG_DIR;
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "zarr-cmdv-config-"));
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
const cliRun = (args: string[]) =>
  cli.runRaw(args, { NEMAR_ZARR_BASE: h.stand.url, NEMAR_ZARR_DATA_PLANE: h.stand.url });
process.on("exit", () => cli.stop());

type Terminal = NodeJS.ReadableStream & { isTTY?: boolean };
function terminal(answers: string[]): Terminal {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = true;
  for (const a of answers) input.write(`${a}\n`);
  return input;
}
function noTerminal(): Terminal {
  const input = new PassThrough();
  input.end();
  return input;
}

async function cmd(
  args: string[],
  options: ZarrDownloadCommandOptions = {},
  io: Partial<CommandIo> & { answers?: string[] } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const { answers, ...rest } = io;
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (answers !== undefined) output.isTTY = true;
  let prompts = "";
  output.on("data", (b) => {
    prompts += b.toString();
  });
  // A test that answers questions takes its root from the variable, so no offer to save a
  // `--data-root` comes before the question under test.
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
  };
}

const versions = (root = h.root) => readdirSync(join(root, ID, "zarr")).sort();

describe.skipIf(!ready)("the flags exist on every spelling", () => {
  test("--help lists them on nemar zarr download and the --verify ones on dataset download", async () => {
    const zarr = await cliRun(["zarr", "download", "--help"]);
    for (const flag of ["--resume", "--update", "--prune", "--verify-local", "--verify-remote"]) {
      expect(zarr.stdout, flag).toContain(flag);
    }
    for (const prefix of [["dataset", "download"], ["download"]]) {
      const help = await cliRun([...prefix, "--help"]);
      for (const flag of ["--resume", "--update", "--prune", "--verify-local", "--verify-remote"]) {
        expect(help.stdout, `${prefix.join(" ")} ${flag}`).toContain(flag);
      }
    }
  });

  test("the verify flags without --zarr are refused on the BIDS download", async () => {
    const r = await cliRun(["dataset", "download", ID, "--verify-local"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/--verify-local can only be used with --zarr/);
  });

  test("--update and --verify-* give byte-identical copies and the same --json report on all spellings", async () => {
    const roots = ["a", "b", "c"].map((n) => join(h.root, n));
    const first = [ID, "--subjects", "sub-01", "--data-root"];
    await cliRun(["zarr", "download", ...first, roots[0] as string]);
    await cliRun(["zarr", "download", ...first, roots[1] as string]);
    await cliRun(["zarr", "download", ...first, roots[2] as string]);
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const flags = ["--update", "--verify-local", "--verify-remote", "--json", "--data-root"];
    const runs = [
      await cliRun(["zarr", "download", ID, ...flags, roots[0] as string]),
      await cliRun(["dataset", "download", ID, "--zarr", ...flags, roots[1] as string]),
      await cliRun(["download", ID, "--zarr", ...flags, roots[2] as string]),
    ];
    for (const r of runs) expect(r.exitCode, r.stderr).toBe(0);
    const reports = runs.map((r, i) => {
      // One JSON document on standard output, and only that.
      const report = JSON.parse(r.stdout.replaceAll(roots[i] as string, "<root>"));
      report.size.availableBytes = null;
      return report;
    });
    expect(reports[0]).toMatchObject({
      outcome: "complete",
      mode: "update",
      reuse: { storesReused: 1, filesLinked: expect.any(Number) },
      verification: { local: { requested: true }, remote: { requested: true } },
    });
    expect(reports[1]).toEqual(reports[0]);
    expect(reports[2]).toEqual(reports[0]);
    const [a, b, c] = roots.map((r) => join(r, ID, "zarr", reports[0].versionId));
    const files = dataFiles(a as string);
    expect(files.length).toBeGreaterThan(5);
    for (const other of [b, c]) expect(dataFiles(other as string)).toEqual(files);
    h.expectIdenticalToServer(a as string);
  });
});

describe.skipIf(!ready)("a plain re-run, --resume and --update at the command", () => {
  test("after a re-conversion a plain re-run and --resume exit 1 with the shell-quoted --update command, and write nothing", async () => {
    await cmd([ID], { subjects: "sub-01" });
    reconvert(h.stand, h.src, { changed: [S1.zarr] });
    const before = versions();
    for (const options of [{}, { resume: true }]) {
      const r = await cmd([ID], { subjects: "sub-01", ...options });
      expect(r.result, JSON.stringify(options)).toMatchObject({ code: 1, answered: true });
      expect(r.err.join("\n")).toContain(
        `nemar zarr download ${ID} --update --data-root ${h.root}`,
      );
    }
    expect(versions()).toEqual(before);
  });

  test("a data root with a space or a quote is quoted in the command it suggests", async () => {
    const odd = join(h.root, "it's here");
    await cmd([ID], { subjects: "sub-01", dataRoot: odd });
    reconvert(h.stand, h.src, { changed: [S1.zarr] });
    const r = await cmd([ID], { subjects: "sub-01", dataRoot: odd });
    expect(r.err.join("\n")).toContain(`--data-root '${odd.replaceAll("'", "'\\''")}'`);
  });

  test("--update with no filters repeats the recorded selection; the summary and --json report the reuse", async () => {
    await cmd([ID], { subjects: "sub-01,sub-02" });
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const human = await cmd([ID], { update: true });
    expect(human.result.code).toBe(0);
    const text = human.out.join("\n");
    expect(text).toMatch(/Updated from /);
    expect(text).toMatch(/Reused\s+1 of 1 stores checked against .*: \d+ files hard-linked/);
    expect(human.result.report?.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
  });

  test("a filtered --update exits 0 with --require-complete, says what it left, and --json carries notInThisRun", async () => {
    await cmd([ID]);
    reconvert(h.stand, h.src, { changed: [S1.zarr] });
    const human = await cmd([ID], { update: true, subjects: "sub-01", requireComplete: true });
    expect(human.result.code).toBe(0);
    expect(human.out.join("\n")).toMatch(
      /2 recordings of the recorded selection were not part of this run; run `--update` without filters to bring them to /,
    );
    expect(human.result.report?.stores.map((z) => z.zarr)).toEqual([S1.zarr]);
    expect(human.result.report?.status).toBe("in_progress");
    reconvert(h.stand, h.src, {
      changed: [S1.zarr],
      updated_utc: "2026-12-12T11:00:00Z",
      source_commit: "c".repeat(40),
    });
    const json = await cmd([ID], { update: true, subjects: "sub-01", json: true });
    expect(JSON.parse(json.out.join("\n")).notInThisRun).toBe(2);
  });

  test("--update --level0-only over a full download says why the version stays in progress; an unfiltered --update does not", async () => {
    await cmd([ID]);
    reconvert(h.stand, h.src, { changed: [S1.zarr] });
    const narrow = await cmd([ID], { update: true, level0Only: true });
    expect(narrow.result.report?.status).toBe("in_progress");
    expect(narrow.result.report?.notInThisRun).toBe(0);
    expect(narrow.out.join("\n")).toMatch(
      /Level\s+this run worked at a narrower level \(--level0-only or --no-data\) than the recorded selection, so \S+ stays in progress; run `--update` without a level flag to complete it/,
    );
    const json = await cmd([ID], { update: true, level0Only: true, json: true });
    expect(JSON.parse(json.out.join("\n")).workNarrower).toBe(true);
    const plain = await cmd([ID], { update: true });
    expect(plain.result.report?.workNarrower).toBe(false);
    expect(plain.out.join("\n")).not.toMatch(/this run worked at a narrower level/);
  });

  test("--update --no-data over a complete version of the same index leaves it complete and prints no Level line", async () => {
    const first = await cmd([ID]);
    expect(first.result.report?.status).toBe("complete");
    const narrow = await cmd([ID], { update: true, data: false });
    expect(narrow.result.report?.status).toBe("complete");
    expect(narrow.result.report?.versionId).toBe(first.result.report?.versionId as string);
    expect(narrow.out.join("\n")).not.toMatch(/Level\s+this run worked at a narrower level/);
    const json = await cmd([ID], { update: true, data: false, json: true });
    expect(JSON.parse(json.out.join("\n")).workNarrower).toBe(true);
  });

  test("--update --level0-only over a complete version of the same index keeps every store complete", async () => {
    const first = await cmd([ID]);
    const narrow = await cmd([ID], { update: true, level0Only: true });
    const report = narrow.result.report;
    expect(report?.versionId).toBe(first.result.report?.versionId as string);
    expect(report?.workNarrower).toBe(true);
    expect(report?.status).toBe("complete");
    expect(report?.stores.map((x) => x.state)).toEqual(["complete", "complete", "complete"]);
    expect(narrow.out.join("\n")).toMatch(/3 complete of 3/);
    expect(narrow.out.join("\n")).not.toMatch(/Level\s+this run worked at a narrower level/);
  });

  test("--update --level0-only repairs a corrupted level-0 chunk: that store stops at level 0, the others stay complete", async () => {
    const first = await cmd([ID]);
    const dir = join(h.root, ID, "zarr", first.result.report?.versionId as string);
    const path = join(dir, S1.zarr, h.level0Chunk(S1.zarr));
    chmodSync(path, 0o644);
    const bytes = readFileSync(path);
    bytes[0] = (bytes[0] as number) ^ 0xff;
    writeFileSync(path, bytes);
    const narrow = await cmd([ID], { update: true, level0Only: true });
    expect(narrow.result.report?.status).toBe("in_progress");
    expect(narrow.out.join("\n")).toMatch(/Level\s+this run worked at a narrower level/);
    const manifest = JSON.parse(readFileSync(join(dir, ".nemar/manifest.json"), "utf8"));
    const flags = (z: string) => {
      const m = manifest.stores.find((x: { zarr: string }) => x.zarr === z);
      return { state: m.state, level0_complete: m.level0_complete };
    };
    expect(flags(S1.zarr)).toEqual({ state: "in_progress", level0_complete: true });
    expect(flags(S2.zarr)).toEqual({ state: "complete", level0_complete: true });
    expect(existsSync(path)).toBe(true);
  });

  test("--json with --update --prune --yes prints exactly one JSON document on standard output", async () => {
    await cmd([ID]);
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const r = await cmd([ID], { update: true, prune: true, yes: true, json: true });
    expect(r.result.code).toBe(0);
    const doc = JSON.parse(r.out.join("\n"));
    expect(doc.prune).toMatchObject({ requested: true, ran: true });
    expect(doc.prune.removed.length).toBe(1);
    // The warning went to standard error.
    expect(r.err.join("\n")).toContain("will fail when it next opens a file");
  });
});

describe.skipIf(!ready)("--prune asks first", () => {
  test("with no terminal and no --yes it is refused before anything is downloaded", async () => {
    await cmd([ID]);
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    h.stand.requestLog.length = 0;
    const r = await cmd([ID], { update: true, prune: true });
    expect(r.result).toMatchObject({ code: 1, answered: true });
    expect(r.err.join("\n")).toContain("--prune deletes older versions and needs confirmation");
    expect(h.stand.requestLog).toEqual([]);
    expect(versions().length).toBe(1);
  });

  test("in a terminal it shows the versions and the space freed, and deletes nothing if the user declines", async () => {
    const first = await cmd([ID]);
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const r = await cmd([ID], { update: true, prune: true }, { answers: ["n"] });
    expect(r.result.code).toBe(0);
    const shown = r.out.join("\n") + r.err.join("\n");
    expect(shown).toContain(`${first.result.report?.versionId}  frees about`);
    expect(shown).toContain("Files shared by hard link with the new version");
    expect(shown).toContain("will fail when it next opens a file");
    expect(r.prompts).toContain("Delete 1 older version(s)? [y/N]");
    expect(versions().length).toBe(2);
    expect(r.out.join("\n")).toMatch(/Kept\s+.*deleting it was not confirmed/);
  });

  test("answering yes deletes, and --yes without a terminal is the confirmation", async () => {
    const first = await cmd([ID]);
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const yes = await cmd([ID], { update: true, prune: true }, { answers: ["y"] });
    expect(yes.result.report?.prune?.removed.length).toBe(1);
    expect(versions()).toEqual([yes.result.report?.versionId as string]);
    expect(versions()).not.toContain(first.result.report?.versionId as string);
    reconvert(h.stand, h.src, {
      changed: [S2.zarr],
      updated_utc: "2026-12-12T11:00:00Z",
      source_commit: "c".repeat(40),
    });
    const noTty = await cmd([ID], { update: true, prune: true, yes: true });
    expect(noTty.result.report?.prune?.removed.length).toBe(1);
    expect(versions().length).toBe(1);
  });
});

describe.skipIf(!ready)("-o is the dataset folder for versions too", () => {
  test("--update --prune with -o keeps versions, the lock and the retired folder under it", async () => {
    const dir = join(h.root, "mine", ID);
    await cmd([ID], { dataRoot: undefined, output: dir, yes: true });
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const r = await cmd([ID], {
      dataRoot: undefined,
      output: dir,
      yes: true,
      update: true,
      prune: true,
    });
    expect(r.result.code).toBe(0);
    expect(readdirSync(join(dir, "zarr"))).toEqual([r.result.report?.versionId as string]);
    expect(
      existsSync(join(dir, ".nemar/retired")) ? readdirSync(join(dir, ".nemar/retired")) : [],
    ).toEqual([]);
    expect(existsSync(join(h.root, ID))).toBe(false);
    // A refusal names the -o folder in the command it suggests.
    reconvert(h.stand, h.src, {
      changed: [S1.zarr],
      updated_utc: "2026-12-12T11:00:00Z",
      source_commit: "c".repeat(40),
    });
    const refused = await cmd([ID], { dataRoot: undefined, output: dir, yes: true });
    expect(refused.err.join("\n")).toContain(`--update -o ${dir}`);
  });
});
