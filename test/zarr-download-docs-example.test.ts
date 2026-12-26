/**
 * The Python reader example of the docs draft (`.context/draft-docs-local-mcp-zarr-download.md`)
 * runs as written: the script is copied out of the draft and run with `uv run` on a copy made by
 * the real downloader from the S3 stand-in, with one `complete` store, one with only
 * `level0_complete` and one `pending` store (a run killed before it planned it).
 *
 * NO MOCKS. Real zarr-python through `uv`; the window it writes is compared with what the
 * engine's read core reads from the server. Skipped without `uv`.
 */

import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleWindow } from "../shared/zarr/assemble";
import { readLevel0Window } from "../shared/zarr/read";
import { MemoryJsonCache, createPublicFetcher } from "../src/lib/zarr-engine/http";
import { Gate } from "./helpers/s3-standin";
import { ID, createHarness, ready, spec, store } from "./helpers/zarr-download-harness";

const DRAFT = join(import.meta.dir, "..", ".context", "draft-docs-local-mcp-zarr-download.md");
const RUNNER = join(import.meta.dir, "helpers", "zarr-download-runner.ts");
const GROUP = "eeg_250hz";
const N = 7000;
/** Crosses the shard boundary at 3000. */
const START = 2800;
const COUNT = 400;

const DONE = store("sub-31");
const LEVEL0 = store("sub-32");
const PENDING = store("sub-33");
const ALL = [DONE, LEVEL0, PENDING];
// Smooth signals: the engine's decoder does not read a frame stored uncompressed.
const h = createHarness({
  extra: ALL.map((s, i) => spec(s.zarr, 41 + i, { kind: "smooth" })),
  published: ALL,
});

/** The script between the draft's example heading and the end of its Python block. */
function exampleScript(): string {
  const draft = readFileSync(DRAFT, "utf8");
  const section = draft.slice(draft.indexOf("### Example: reading the copy from Python"));
  const script = /```python\n([\s\S]*?)```/.exec(section)?.[1];
  if (!script?.startsWith("# /// script")) throw new Error("no Python example in the draft");
  return script;
}

/** Every file below `dir`, with what a write would change. */
function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => {
      const path = join(e.parentPath, e.name);
      const st = statSync(path);
      const md5 = e.isFile() ? createHash("md5").update(readFileSync(path)).digest("hex") : "dir";
      return `${path.slice(dir.length)} ${st.mode} ${st.mtimeMs} ${md5}`;
    })
    .sort();
}

/** A little-endian float64, C-order `.npy` file as rows. */
function readNpy(path: string): number[][] {
  const bytes = readFileSync(path);
  const headerLength = bytes.readUInt16LE(8);
  const header = bytes.subarray(10, 10 + headerLength).toString("latin1");
  expect(header).toContain("'descr': '<f8'");
  expect(header).toContain("'fortran_order': False");
  const [rows, columns] = (/'shape': \((\d+), (\d+)\)/.exec(header) ?? []).slice(1).map(Number) as [
    number,
    number,
  ];
  const data = 10 + headerLength;
  return Array.from({ length: rows }, (_, i) =>
    Array.from({ length: columns }, (_, j) => bytes.readDoubleLE(data + (i * columns + j) * 8)),
  );
}

/** What the engine's read core reads from the server, in physical units. */
async function engine(zarr: string): Promise<number[][]> {
  const meta = JSON.parse(
    new TextDecoder().decode(h.stand.files.get(`${ID}/zarr/${zarr}/${GROUP}/0/zarr.json`)),
  ) as { attributes: { scale: number[]; offset: number[] } };
  const read = await readLevel0Window({
    fetcher: createPublicFetcher(),
    cache: new MemoryJsonCache("public"),
    key: { datasetId: ID, sourceCommit: "x".repeat(40), convertedAt: null },
    dataBase: `${h.stand.url}/${ID}/zarr/`,
    zarr,
    groupName: GROUP,
    shardSamples: 3000,
    chunkSamples: 500,
    nInner: 6,
    nChannelsInStore: 4,
    nSamplesTotal: N,
    startSample: START,
    endSampleExclusive: START + COUNT,
  });
  if (!read.ok) throw new Error(read.detail);
  const { values } = assembleWindow({
    channels: [0, 1, 2, 3],
    startSample: START,
    nSamples: COUNT,
    segments: read.segments,
    scale: meta.attributes.scale,
    offset: meta.attributes.offset,
    fillValue: 0,
  });
  return values.map((row) => Array.from(row));
}

/** The harness's index names no groups; the converter's does, and the example reads them. */
function publishGroups(): void {
  const key = `${ID}/zarr/index.json`;
  const index = JSON.parse(new TextDecoder().decode(h.stand.files.get(key)));
  for (const s of index.stores) {
    s.groups = [{ name: GROUP, modality: "EEG", rate: 250, n_channels: 4, n_samples: N }];
  }
  h.stand.put(key, new TextEncoder().encode(JSON.stringify(index)), h.stand.meta.get(key));
}

const only = (sub: string) => ({ filters: {}, prefixes: [sub] });

/** A download of `PENDING` killed while it fetches that store's first document. */
async function killBeforePlanning(): Promise<void> {
  const gate = new Gate();
  h.stand.fault(`${ID}/zarr/${PENDING.zarr}/zarr.json`, { kind: "hold", afterBytes: 0, gate });
  const options = h.options({ mode: "update", selection: only("sub-33") });
  const child = Bun.spawn([process.execPath, RUNNER, JSON.stringify(options)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const first = await Promise.race([
    gate.reached.then(() => "held" as const),
    child.exited.then(() => "exited" as const),
  ]);
  expect(first, "the run reached the held document").toBe("held");
  child.kill("SIGKILL");
  await child.exited;
  gate.release();
  h.stand.clearFaults();
}

describe.skipIf(!ready)("the docs draft's Python example", () => {
  let work = "";
  let script = "";
  let versionDir = "";

  beforeAll(() => {
    if (ready) work = mkdtempSync(join(tmpdir(), "zarr-docs-example-"));
    return () => {
      if (work) rmSync(work, { recursive: true, force: true });
    };
  });

  beforeEach(async () => {
    publishGroups();
    rmSync(join(work, "out"), { recursive: true, force: true });
    script = join(work, "read_copy.py");
    writeFileSync(script, exampleScript());
    versionDir = (await h.run({ selection: only("sub-31") })).versionDir;
    await h.run({ mode: "update", selection: only("sub-32"), level0Only: true });
    await killBeforePlanning();
    const states = h.manifestOf(versionDir).stores.map((s) => [s.zarr, s.state, s.level0_complete]);
    expect(states).toEqual([
      [DONE.zarr, "complete", true],
      [LEVEL0.zarr, "in_progress", true],
      [PENDING.zarr, "pending", undefined],
    ]);
  });

  async function runExample(extra: string[] = [], out = join(work, "out")) {
    const child = Bun.spawn(
      [
        "uv",
        "run",
        "--quiet",
        "--no-project",
        "--python",
        "3.12",
        script,
        h.root,
        ID,
        out,
        "--start",
        String(START),
        "--samples",
        String(COUNT),
        ...extra,
      ],
      { cwd: work, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, stdout, stderr };
  }

  const written = (): string[] => readdirSync(join(work, "out")).sort();
  const fileOf = (zarr: string): string =>
    `${zarr.replace(/\.zarr$/, "").replaceAll("/", "__")}.npy`;

  test("reads only the complete store, exactly as the engine does, and writes elsewhere", async () => {
    // A newer folder that was superseded is not the version to read.
    const newer = join(h.root, ID, "zarr", "2099-01-01T000000Z-aaaaaaaaaaaa");
    mkdirSync(join(newer, ".nemar"), { recursive: true });
    cpSync(join(versionDir, ".nemar/manifest.json"), join(newer, ".nemar/manifest.json"));
    const manifest = JSON.parse(readFileSync(join(newer, ".nemar/manifest.json"), "utf8"));
    rmSync(join(newer, ".nemar/manifest.json"), { force: true });
    writeFileSync(
      join(newer, ".nemar/manifest.json"),
      JSON.stringify({ ...manifest, superseded_by: manifest.version_id }),
    );
    const before = snapshot(versionDir);

    const run = await runExample();
    expect(run.code, run.stderr).toBe(0);
    const m = h.manifestOf(versionDir);
    expect(run.stdout).toContain(`version_id     ${m.version_id}`);
    expect(run.stdout).toContain("status         in_progress");
    expect(run.stdout).toContain(`source_commit  ${m.source_commit}`);
    expect(run.stdout).toContain(`skipped        ${LEVEL0.zarr}`);
    expect(run.stdout).toContain(`skipped        ${PENDING.zarr}`);
    expect(written()).toEqual([fileOf(DONE.zarr)]);

    const values = readNpy(join(work, "out", fileOf(DONE.zarr)));
    expect(values.flat().some((v) => v !== 0)).toBe(true);
    expect(values).toEqual(await engine(DONE.zarr));
    expect(snapshot(versionDir)).toEqual(before);
  }, 120_000);

  test("with --level0 the level0_complete store is read too, never the pending one", async () => {
    const run = await runExample(["--level0"]);
    expect(run.code, run.stderr).toBe(0);
    expect(written()).toEqual([fileOf(DONE.zarr), fileOf(LEVEL0.zarr)]);
    expect(readNpy(join(work, "out", fileOf(LEVEL0.zarr)))).toEqual(await engine(LEVEL0.zarr));
  }, 120_000);

  test("an output folder inside the data root is refused", async () => {
    const run = await runExample([], join(h.root, "out"));
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("outside the data root");
    expect(existsSync(join(h.root, "out"))).toBe(false);
  }, 120_000);
});
