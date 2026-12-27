/**
 * `nemar zarr read` over a downloaded copy (ADR 0198 decision 7).
 *
 * NO MOCKS. The CLI is a real subprocess that starts the real engine as a second one. The dataset
 * is real zarr-python stores published on the S3 stand-in, which is also the Zarr host; the copy is
 * made by the real downloader; "offline" is a port nothing listens on. A second stand-in holds a
 * fixture of the same geometry with other samples, to tell the copy's bytes from the host's. The
 * re-check is driven through the engine's `afterLocalRead` hook (`helpers/zarr-recheck-cli.ts`),
 * and the MCP server's sentences are taken from its own tool over the same copy.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatalogApi, serveCatalogApi } from "../backend/test/helpers/catalog-api";
import { freshDb } from "../backend/test/helpers/d1";
import { provenanceSourceSchema } from "../shared/contract/mcp";
import type { ZarrIndex } from "../shared/contract/zarr-index";
import type { RecordingToolDeps } from "../shared/mcp/deps";
import { readWindowTool } from "../shared/mcp/tools/read-window";
import { publicCatalogSource } from "../src/lib/mcp/catalog-source";
import { dataRootCopySource } from "../src/lib/mcp/copy-source";
import { diskProjectionStore } from "../src/lib/mcp/projection-store";
import { createToolFetch } from "../src/lib/mcp/tool-fetch";
import { loopbackIndexSchema } from "../src/lib/zarr-download/index-schema";
import { resolveEngineConfig } from "../src/lib/zarr-engine/engine-config";
import { engineCopy } from "../src/lib/zarr-engine/local-copy";
import { openRecording, publicSource } from "../src/lib/zarr-engine/source";
import { assertLoopbackApi } from "./helpers/loopback-api";
import { type S3Standin, startS3Standin } from "./helpers/s3-standin";
import { SUBPROCESS_TEST_TIMEOUT_MS, ready } from "./helpers/zarr-download-harness";
import { type IndexDoc, downloadCopy, publishIndex, putIndex } from "./helpers/zarr-mcp-copy";
import { snapshot } from "./helpers/zarr-versions";

setDefaultTimeout(SUBPROCESS_TEST_TIMEOUT_MS * 2);

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
const RECHECK_ENTRY = join(import.meta.dir, "helpers", "zarr-recheck-cli.ts");
const fixtureIndex = JSON.parse(
  readFileSync(join(ROOT, "backend", "test", "fixtures", "mcp", "nm000329-index.json"), "utf8"),
);

const ID = "nm000329";
const GROUP = "eeg_250hz";
const stores = fixtureIndex.stores.slice(0, 3) as Array<{ zarr: string; path: string }>;
const [S1, S2] = stores.map((s) => s.zarr) as [string, string];
const [R1, R2] = stores.map((s) => s.path) as [string, string];
const NEWER = "2026-11-01T00:00:00Z";
const OLDER = "2026-08-01T00:00:00Z";

/** Level 0 holds 200 samples at 250 Hz, in two shards of two chunks. */
const index: IndexDoc = {
  ...fixtureIndex,
  store_count: stores.length,
  n_recordings: stores.length,
  discovered_count: stores.length,
  failure_count: 0,
  pending_count: 0,
  failures: [],
  events_parquet: undefined,
  pending: [],
  stores: stores.map((s) => ({
    ...s,
    groups: [
      {
        name: GROUP,
        modality: "EEG",
        rate: 250,
        n_channels: 4,
        n_samples: 200,
        duration_s: 0.8,
        n_view_levels: 1,
        view_chunk_columns: 50,
        chunk_samples: 50,
        shard_samples: 100,
      },
    ],
  })),
};

const generated = (seed: number) =>
  stores.map((s, i) => ({
    zarr: s.zarr,
    channels: 4,
    samples: 200,
    chunk_samples: 50,
    shard_samples: 100,
    kind: "smooth" as const,
    seed: seed + i,
    views: [1],
  }));

const temps: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

interface Run {
  stdout: string;
  stderr: string;
  exitCode: number;
}

describe.skipIf(!ready)("nemar zarr read over a downloaded copy", () => {
  let stand: S3Standin;
  /** The same dataset with other samples: what a swapped shard of the copy holds. */
  let other: S3Standin;
  let db: Database;
  let api: CatalogApi;
  let closed = "";
  let served: IndexDoc;
  /** Holds every store. */
  let full = "";
  /** Holds S1 and nothing of S2 or S3. */
  let partial = "";

  interface Options {
    env?: Record<string, string>;
    cacheDir?: string;
    configDir?: string;
    entry?: string;
  }
  async function nemar(args: string[], options: Options = {}): Promise<Run> {
    const configDir = options.configDir ?? temp("zarr-read-config-");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: configDir,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      NO_COLOR: "1",
      NEMAR_NO_UPDATE_CHECK: "1",
      NEMAR_CONFIG_DIR: configDir,
      NEMAR_ZARR_BASE: stand.url,
      NEMAR_ZARR_DATA_PLANE: `${stand.url}/data`,
      NEMAR_ZARR_DISK_CACHE_DIR: options.cacheDir ?? temp("zarr-read-cache-"),
      TEST_API_URL: stand.url,
      ...options.env,
    };
    assertLoopbackApi(env, "test/zarr-read-copy.test.ts");
    const proc = Bun.spawn({
      cmd: [process.execPath, options.entry ?? ENTRY, ...args],
      cwd: ROOT,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { stdout, stderr, exitCode: await proc.exited };
  }

  const offline = () => ({
    TEST_API_URL: closed,
    NEMAR_ZARR_BASE: closed,
    NEMAR_ZARR_DATA_PLANE: `${closed}/data`,
  });

  /** `zarr read` of the first `duration` seconds of a recording. */
  const args = (recording: string, more: string[] = [], duration = "0.4") => [
    "zarr",
    "read",
    ID,
    recording,
    "--start",
    "0",
    "--duration",
    duration,
    "--units",
    "digital",
    ...more,
  ];

  /** Requests for anything of the dataset's Zarr copy but `index.json`. */
  const dataRequests = () =>
    stand.requestLog.filter(
      (r) => r.key.startsWith(`${ID}/zarr/`) && !r.key.endsWith("/index.json"),
    );
  const versionIn = (dataRoot: string) => readdirSync(join(dataRoot, ID, "zarr"))[0] as string;
  const serveIndex = (over: Record<string, unknown> = {}) =>
    putIndex(stand, { ...served, ...over });
  const scratchCopy = (from: string): string => {
    const to = temp("zarr-read-scratch-");
    cpSync(from, to, { recursive: true });
    return to;
  };
  const manifestOf = (dataRoot: string, version = versionIn(dataRoot)) =>
    join(dataRoot, ID, "zarr", version, ".nemar", "manifest.json");
  const editManifest = (path: string, edit: (doc: Record<string, unknown>) => void) => {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    edit(doc);
    chmodSync(path, 0o644);
    writeFileSync(path, JSON.stringify(doc));
  };
  /** Put the other fixture's first shard of S1 into the copy, its flags untouched. */
  const swapShard = (dataRoot: string): void => {
    const key = `${S1}/${GROUP}/0/c/0/0`;
    const file = join(dataRoot, ID, "zarr", versionIn(dataRoot), key);
    const bytes = other.files.get(`${ID}/zarr/${key}`) as Uint8Array;
    expect(Buffer.from(bytes).equals(readFileSync(file))).toBe(false);
    chmodSync(file, 0o644);
    writeFileSync(file, bytes);
    chmodSync(file, 0o444);
  };

  /** The `--json` report of a read that worked, its `source` checked against the MCP schema. */
  const report = (run: Run) => {
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    const doc = JSON.parse(run.stdout);
    if (doc.source !== undefined) provenanceSourceSchema.parse(doc.source);
    expect(doc.window.source).toBeUndefined();
    expect(doc.window.notes).toBeUndefined();
    return doc;
  };

  /** A read's values (int16, channel-major), through `--out`, with its `--json` report. */
  async function values(
    recording: string,
    options: Options,
    more: string[] = [],
    duration = "0.4",
  ) {
    const out = join(temp("zarr-read-out-"), "w.bin");
    const run = await nemar(args(recording, ["--json", "--out", out, ...more], duration), options);
    const doc = report(run);
    return { doc, bytes: readFileSync(out) };
  }

  const where = (root: string, from = "--data-root") => `data root ${root} (from ${from})`;
  const copyLine = (version: string, root: string, from?: string) =>
    `Read from the downloaded copy, version ${version}, ${where(root, from)}.`;
  const offlineNote = (version: string, root: string) =>
    `Served offline from the downloaded copy, version ${version}, ${where(root)}. The network could not be reached, so neither the dataset's public status nor the live version could be checked.`;
  const CHANGED =
    "The downloaded copy changed during the read, so this answer uses the remote copy.";

  /** The note `nemar mcp serve`'s own `read_window` gives for S2 over the same copy. */
  async function mcpNote(dataRoot: string): Promise<string> {
    const config = resolveEngineConfig({
      NEMAR_ZARR_BASE: stand.url,
      NEMAR_ZARR_DISK_CACHE_DIR: temp("zarr-read-mcp-"),
    });
    const toolFetch = createToolFetch({ disk: config.diskCache, identityOf: () => undefined });
    const deps: RecordingToolDeps = {
      catalog: publicCatalogSource({ apiUrl: api.url }),
      index: {
        async read() {
          const response = await fetch(`${stand.url}/${ID}/zarr/index.json`);
          const doc = loopbackIndexSchema.parse(await response.json()) as ZarrIndex;
          return {
            status: "ok",
            index: doc,
            formatVersion: 3,
            etag: null,
            sourceCommit: doc.source_commit,
            bytes: 0,
          };
        },
      },
      projections: diskProjectionStore(config.diskCache, () => {}),
      fetch: toolFetch.fetch,
      rawGithubBase: closed,
      datasetOrg: "nemarDatasets",
      copy: dataRootCopySource({ path: dataRoot, source: "flag" }),
    };
    const { result } = await readWindowTool(deps, {
      dataset_id: ID,
      recording: S2,
      start_s: 0,
      duration_s: 0.4,
    });
    const note = result.content
      .map((c) => (c.type === "text" ? c.text : ""))
      .find((text) => text.includes("downloaded yet"));
    expect(note).toContain(`Store ${S2} isn't downloaded yet in version`);
    return note as string;
  }

  beforeAll(async () => {
    stand = await startS3Standin();
    other = await startS3Standin();
    served = publishIndex(stand, index, { stores: generated(1) });
    publishIndex(other, index, { stores: generated(50) });
    full = temp("zarr-read-full-");
    await downloadCopy(stand, full, ID);
    partial = temp("zarr-read-partial-");
    await downloadCopy(stand, partial, ID, { selection: { filters: {}, stores: [S1] } });

    db = freshDb();
    db.query(
      `INSERT INTO datasets (dataset_id, owner_user_id, name, visibility, status, is_sandbox,
         zarr_status, zarr_store_count, zarr_source_commit, zarr_converted_at, license)
       VALUES (?, -1, ?, 'public', 'active', 0, 'ready', 3, ?, '2026-09-05 05:00:00', 'CC0')`,
    ).run(ID, ID, fixtureIndex.source_commit);
    api = serveCatalogApi(db);
    const gone = Bun.serve({ port: 0, fetch: () => new Response() });
    closed = `http://127.0.0.1:${gone.port}`;
    gone.stop(true);
  }, 180_000);

  afterAll(() => {
    api?.stop();
    stand?.stop();
    other?.stop();
    db?.close();
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    stand.clearFaults();
    serveIndex();
    stand.requestLog.length = 0;
  });

  test("a covered store is read from the copy, with the same bytes and no data request", async () => {
    const remote = await values(R1, {});
    expect(remote.doc.source).toBeUndefined();
    expect(remote.doc.notes).toBeUndefined();
    stand.requestLog.length = 0;
    const version = versionIn(full);

    const local = await values(R1, {}, ["--data-root", full]);
    expect(local.bytes.equals(remote.bytes)).toBe(true);
    expect(local.doc.source).toEqual({
      kind: "local",
      version_id: version,
      data_root: full,
      data_root_source: "flag",
    });
    expect(local.doc.notes).toEqual([copyLine(version, full)]);
    expect(local.doc.window).toEqual(remote.doc.window);

    const summary = await nemar(args(R1, ["--data-root", full]));
    expect(summary.exitCode, summary.stderr).toBe(0);
    expect(summary.stdout).toContain(`  ${copyLine(version, full)}\n`);
    expect(dataRequests()).toEqual([]);
  });

  test.each([
    ["env", "NEMAR_ZARR_DATA_ROOT"],
    ["config", "config"],
  ])("a root from %s is used and named", async (source, named) => {
    const configDir = temp("zarr-read-saved-");
    if (source === "config") {
      writeFileSync(join(configDir, "config.json"), JSON.stringify({ zarrDataRoot: full }));
    }
    const env: Record<string, string> = source === "env" ? { NEMAR_ZARR_DATA_ROOT: full } : {};
    const { doc } = await values(R1, { configDir, env });
    expect(doc.source).toMatchObject({ kind: "local", data_root_source: source });
    expect(doc.notes).toEqual([copyLine(versionIn(full), full, named)]);
    expect(dataRequests()).toEqual([]);
  });

  test("with no copy of the dataset, or only inherited engine variables, nothing changes", async () => {
    const empty = temp("zarr-read-empty-");
    for (const run of [
      await values(R1, {}, ["--data-root", empty]),
      await values(R1, {
        env: { NEMAR_ZARR_COPY_ROOT: full, NEMAR_ZARR_COPY_ROOT_SOURCE: "env" },
      }),
    ]) {
      expect(run.doc.source).toBeUndefined();
      expect(run.doc.notes).toBeUndefined();
    }
    const summary = await nemar(args(R1, ["--data-root", empty]));
    expect(summary.stdout).not.toContain("downloaded copy");
  });

  test.each([
    ["not downloaded", () => partial],
    [
      "downloaded with --no-data",
      async () => {
        const root = temp("zarr-read-nodata-");
        await downloadCopy(stand, root, ID, { metadataOnly: true });
        return root;
      },
    ],
    [
      "without level0_complete",
      () => {
        const root = scratchCopy(full);
        editManifest(manifestOf(root), (doc) => {
          for (const s of doc.stores as Array<Record<string, unknown>>) {
            s.level0_complete = false;
          }
        });
        return root;
      },
    ],
  ])("a recording %s reads remotely with the MCP server's note", async (_what, rootOf) => {
    const root = await rootOf();
    const note = await mcpNote(root);
    const remote = await values(R2, {});
    stand.requestLog.length = 0;

    const read = await values(R2, {}, ["--data-root", root]);
    expect(read.doc.source).toEqual({ kind: "remote" });
    expect(read.doc.notes).toEqual([note]);
    expect(read.bytes.equals(remote.bytes)).toBe(true);
    expect(dataRequests().length).toBeGreaterThan(0);

    const summary = await nemar(args(R2, ["--data-root", root]));
    expect(summary.stdout).toContain(`  ${note}\n`);
    expect(summary.stdout).not.toContain("Read from the downloaded copy");
  });

  test("a copy of another version is not read, and the note says how to update", async () => {
    serveIndex({ updated_utc: NEWER });
    const root = scratchCopy(full);
    swapShard(root);
    const remote = await values(R1, {});
    const read = await values(R1, {}, ["--data-root", root]);
    expect(read.bytes.equals(remote.bytes)).toBe(true);
    expect(read.doc.source).toEqual({ kind: "remote" });
    expect(read.doc.notes).toHaveLength(1);
    expect(read.doc.notes[0]).toContain(
      `The downloaded copy under ${where(root)} holds a different version (local ${versionIn(root)}, live 2026-11-01T000000Z-`,
    );
    expect(read.doc.notes[0]).toEndWith(
      `Run \`nemar zarr download ${ID} --update\` to read locally.`,
    );
    expect(read.doc.notes[0]).not.toContain("read_window");
  });

  /** A root with an older version holding every store and a newer one holding only S1. */
  async function twoVersions() {
    const root = temp("zarr-read-two-");
    serveIndex({ updated_utc: OLDER });
    await downloadCopy(stand, root, ID);
    const older = versionIn(root);
    const second = temp("zarr-read-second-");
    serveIndex({ updated_utc: NEWER });
    await downloadCopy(stand, second, ID, { selection: { filters: {}, stores: [S1] } });
    const newer = versionIn(second);
    cpSync(join(second, ID, "zarr", newer), join(root, ID, "zarr", newer), { recursive: true });
    expect(older < newer).toBe(true);
    return { root, older, newer };
  }

  test("offline, the newest usable version is read, or the read fails naming it", async () => {
    const { root, older, newer } = await twoVersions();
    const read = await values(R1, { env: offline() }, ["--data-root", root]);
    expect(read.doc.source).toEqual({
      kind: "local",
      version_id: newer,
      data_root: root,
      data_root_source: "flag",
      offline: true,
    });
    expect(read.doc.notes).toEqual([offlineNote(newer, root)]);
    const summary = await nemar(args(R1, ["--data-root", root]), { env: offline() });
    expect(summary.stdout).toContain(`  ${offlineNote(newer, root)}\n`);
    expect(summary.stdout).not.toContain("Read from the downloaded copy");

    // The older version holds S2; it is not tried.
    const dir = temp("zarr-read-out-");
    const out = join(dir, "w.bin");
    const missed = await nemar(args(R2, ["--data-root", root, "--out", out]), { env: offline() });
    expect(missed.exitCode).toBe(1);
    const said = missed.stdout + missed.stderr;
    expect(said).toContain(
      `Recording "${R2}" of dataset "${ID}" is not downloaded in version ${newer}, and the network can't be reached.`,
    );
    expect(said).toContain(`nemar zarr download ${ID}`);
    expect(said).not.toContain(older);
    expect(said).not.toContain("attach the log");
    expect(missed.stdout).not.toContain("First values");
    expect(readdirSync(dir)).toEqual([]);

    // A superseded version is never chosen.
    editManifest(manifestOf(root, newer), (doc) => {
      doc.superseded_by = older;
    });
    const fallback = await values(R2, { env: offline() }, ["--data-root", root]);
    expect(fallback.doc.source.version_id).toBe(older);
    expect(fallback.doc.notes).toEqual([offlineNote(older, root)]);
  });

  test("offline, a recording the newest copy's index lacks is not downloaded", async () => {
    const absent = "sub-99/eeg/sub-99_task-rest_eeg.edf";
    const version = versionIn(full);
    const run = await nemar(args(absent, ["--data-root", full]), { env: offline() });
    expect(run.exitCode).toBe(1);
    const said = run.stdout + run.stderr;
    expect(said).toContain(
      `Recording "${absent}" of dataset "${ID}" is not downloaded in version ${version}, and the network can't be reached.`,
    );
    expect(said).toContain(`nemar zarr download ${ID}`);

    const online = await nemar(args(absent, ["--data-root", full]));
    expect(online.exitCode).toBe(1);
    expect(online.stdout + online.stderr).toContain(`recording ${absent} is not in dataset ${ID}`);
  });

  test("chunks of the copy that do not decode point to repairing the copy", async () => {
    const root = scratchCopy(full);
    const file = join(root, ID, "zarr", versionIn(root), `${S1}/${GROUP}/0/c/0/0`);
    const bytes = Buffer.from(readFileSync(file));
    // The first chunk's header; the shard's footer, at the end, stays.
    bytes.fill(0xff, 0, 32);
    chmodSync(file, 0o644);
    writeFileSync(file, bytes);

    const run = await nemar(args(R1, ["--data-root", root]));
    expect(run.exitCode).toBe(1);
    const said = run.stdout + run.stderr;
    expect(said).toContain("(from the downloaded copy)");
    expect(said).toContain(`nemar zarr download ${ID} --verify-local`);
    expect(said).not.toContain("nemar engine cache clear");
  });

  test("offline with no usable version: the transport error, as with no data root", async () => {
    const superseded = scratchCopy(full);
    editManifest(manifestOf(superseded), (doc) => {
      doc.superseded_by = "2027-01-01T000000Z-000000000000";
    });
    const today = await nemar(args(R1), { env: offline() });
    expect(today.exitCode).toBe(1);
    expect(today.stdout + today.stderr).toContain("network error fetching");
    for (const root of [temp("zarr-read-empty-"), superseded]) {
      const run = await nemar(args(R1, ["--data-root", root]), { env: offline() });
      expect(run.exitCode).toBe(1);
      expect(run.stdout + run.stderr).toContain("network error fetching");
      expect(run.stdout).not.toContain("downloaded copy");
    }
  });

  test.each([404, 403, 500])(
    "an index.json answered with HTTP %d is not offline: the copy is not read",
    async (status) => {
      stand.fault(`${ID}/zarr/index.json`, { kind: "status", status });
      const today = await nemar(args(R1));
      const run = await nemar(args(R1, ["--data-root", full]));
      expect(run.exitCode).toBe(1);
      expect(run.stdout + run.stderr).toBe(today.stdout + today.stderr);
      expect(run.stdout).not.toContain("downloaded copy");
    },
  );

  describe("a copy that changes between the read and the re-check", () => {
    const changed = (root: string, extra: Record<string, string> = {}): Options => ({
      entry: RECHECK_ENTRY,
      env: { NEMAR_ZARR_TEST_CHANGED_MANIFEST: manifestOf(root), ...extra },
    });

    test("online, the window is read again remotely and reported as remote", async () => {
      const remote = await values(R1, {});
      for (const json of [true, false]) {
        const root = scratchCopy(full);
        swapShard(root);
        const version = versionIn(root);
        stand.requestLog.length = 0;
        const out = join(temp("zarr-read-out-"), "w.bin");
        const run = await nemar(
          args(R1, ["--data-root", root, "--out", out, ...(json ? ["--json"] : [])]),
          changed(root),
        );
        expect(run.exitCode, run.stdout + run.stderr).toBe(0);
        expect(readFileSync(out).equals(remote.bytes)).toBe(true);
        expect(dataRequests().length).toBeGreaterThan(0);
        expect(run.stdout).not.toContain("Read from the downloaded copy");
        expect(run.stdout).not.toContain(version);
        if (json) {
          const doc = report(run);
          expect(doc.source).toEqual({ kind: "remote" });
          expect(doc.notes).toEqual([CHANGED]);
        } else {
          expect(run.stdout).toContain(`  ${CHANGED}\n`);
        }
      }
    });

    test("offline, the read fails and nothing of it reaches the user", async () => {
      for (const json of [true, false]) {
        const root = scratchCopy(full);
        const dir = temp("zarr-read-out-");
        const out = join(dir, "w.bin");
        const run = async () =>
          nemar(
            args(R1, ["--data-root", root, "--out", out, ...(json ? ["--json"] : [])]),
            changed(root, offline()),
          );
        const first = await run();
        expect(first.exitCode).toBe(1);
        expect(first.stdout + first.stderr).toContain(
          "The downloaded copy changed during the read; try again.",
        );
        expect(first.stdout + first.stderr).not.toContain("attach the log");
        expect(first.stdout).not.toContain("First values");
        expect(first.stdout).not.toContain('"window"');
        expect(readdirSync(dir)).toEqual([]);

        // The flags are set again, and a file is already at the path.
        cpSync(manifestOf(full), manifestOf(root), { force: true });
        writeFileSync(out, "kept");
        const second = await run();
        expect(second.exitCode).toBe(1);
        expect(readdirSync(dir)).toEqual(["w.bin"]);
        expect(readFileSync(out, "utf8")).toBe("kept");
      }
    });
  });

  test("remote and local reads keep separate caches", async () => {
    const root = scratchCopy(full);
    swapShard(root);
    const cacheDir = temp("zarr-read-shared-cache-");
    // 1. A remote read fills the disk cache with this window's bytes (150 samples, 2 shards).
    const remote = await values(R1, { cacheDir }, [], "0.6");
    const before = snapshot(cacheDir);
    expect(before.length).toBeGreaterThan(0);
    const replacement = await values(
      R1,
      { env: { NEMAR_ZARR_BASE: other.url, NEMAR_ZARR_DATA_PLANE: `${other.url}/data` } },
      [],
      "0.6",
    );
    stand.requestLog.length = 0;

    // 2 and 3. The same window with the copy: its bytes, not the cached ones.
    const local = await values(R1, { cacheDir }, ["--data-root", root], "0.6");
    expect(local.doc.source.kind).toBe("local");
    const rows = (bytes: Buffer) => {
      const all = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
      return [0, 1, 2, 3].map((c) => Array.from(all.subarray(c * 150, (c + 1) * 150)));
    };
    for (let c = 0; c < 4; c++) {
      const got = rows(local.bytes)[c] as number[];
      const was = rows(remote.bytes)[c] as number[];
      expect(got.slice(0, 100)).toEqual((rows(replacement.bytes)[c] as number[]).slice(0, 100));
      expect(got.slice(0, 100)).not.toEqual(was.slice(0, 100));
      expect(got.slice(100)).toEqual(was.slice(100));
    }
    expect(dataRequests()).toEqual([]);
    expect(snapshot(cacheDir)).toEqual(before);

    // And the copy's bytes never entered the remote cache.
    const again = await values(R1, { cacheDir }, [], "0.6");
    expect(again.bytes.equals(remote.bytes)).toBe(true);
  });

  test("a local read alone leaves no cache entry", async () => {
    const cacheDir = temp("zarr-read-unused-cache-");
    await values(R1, { cacheDir }, ["--data-root", full]);
    const entries = existsSync(cacheDir)
      ? readdirSync(cacheDir, { recursive: true, withFileTypes: true }).filter(
          (e) => e.isFile() && e.name !== ".nemar-zarr-cache",
        )
      : [];
    expect(entries).toEqual([]);
  });

  test.each(["--data-root", "NEMAR_ZARR_DATA_ROOT", "config"])(
    "a wrong root from %s stops the command before the engine starts",
    async (source) => {
      const dir = temp("zarr-read-wrong-");
      writeFileSync(join(dir, "file"), "x");
      const cases = [
        ["some/relative/path", "is not an absolute path"],
        [join(dir, "nope"), "does not exist"],
        [join(dir, "file"), "is not a directory"],
      ] as const;
      const named = source === "config" ? "config `zarrDataRoot`" : source;
      for (const [value, problem] of cases) {
        const configDir = temp("zarr-read-wrong-config-");
        if (source === "config") {
          writeFileSync(join(configDir, "config.json"), JSON.stringify({ zarrDataRoot: value }));
        }
        const env: Record<string, string> =
          source === "NEMAR_ZARR_DATA_ROOT" ? { NEMAR_ZARR_DATA_ROOT: value } : {};
        const flag = source === "--data-root" ? ["--data-root", value] : [];
        const run = await nemar(args(R1, flag), { configDir, env });
        expect(run.exitCode, value).toBe(1);
        expect(run.stdout + run.stderr, value).toContain(
          `The data root "${value}" from ${named} ${problem}. Correct it, or unset it to read remotely.`,
        );
        expect(run.stdout + run.stderr, value).not.toContain("attach the log");
      }
      expect(stand.requestLog.filter((r) => r.key.startsWith(`${ID}/`))).toEqual([]);
    },
  );

  test("engine status shows the data root and where it was set, or none", async () => {
    const status = async (options: Options = {}) => {
      const text = await nemar(["engine", "status"], options);
      const json = await nemar(["engine", "status", "--json"], options);
      expect(text.exitCode, text.stderr).toBe(0);
      return { text: text.stdout, root: JSON.parse(json.stdout).data_root };
    };
    const none = await status();
    expect(none.text).toMatch(/Data root\s+none\n/);
    expect(none.root).toBeNull();

    const env = await status({ env: { NEMAR_ZARR_DATA_ROOT: full } });
    expect(env.text).toContain(`${full} (from NEMAR_ZARR_DATA_ROOT)`);
    expect(env.root).toEqual({ path: full, source: "env" });

    const configDir = temp("zarr-read-status-");
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ zarrDataRoot: partial }));
    const saved = await status({ configDir });
    expect(saved.text).toContain(`${partial} (from config)`);
    expect(saved.root).toEqual({ path: partial, source: "config" });

    const wrong = await nemar(["engine", "status"], {
      env: { NEMAR_ZARR_DATA_ROOT: "/no/such/root" },
    });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.stdout + wrong.stderr).toContain("does not exist");
  });

  // In process: a host that accepts and never answers takes a timeout to see.
  const opened = async (zarrBase: string, dataRoot = full) => {
    const source = publicSource({
      bases: resolveEngineConfig({
        NEMAR_ZARR_BASE: zarrBase,
        NEMAR_ZARR_DATA_PLANE: `${zarrBase}/data`,
      }).bases,
      copy: engineCopy({ path: dataRoot, source: "flag" }, () => {}),
      indexTimeoutMs: 300,
    });
    return openRecording(source, { datasetId: ID, recording: R1 }, () => {});
  };

  test("a host that never answers is offline, and the records request cannot hang it", async () => {
    const silent = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      // Bun would otherwise close a quiet connection itself after ten seconds.
      idleTimeout: 0,
      fetch: () => new Promise<Response>(() => {}),
    });
    try {
      const result = await opened(`http://127.0.0.1:${silent.port}`);
      if (!result.ok) throw new Error(result.message);
      expect(result.value.provenance?.source).toMatchObject({ kind: "local", offline: true });
      expect(result.value.record).toBeNull();
    } finally {
      silent.stop(true);
    }
  });

  test("with no copy of the dataset, a slow index is waited for", async () => {
    const slow = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/index.json")) await Bun.sleep(900);
        return fetch(`${stand.url}${pathname}`);
      },
    });
    try {
      const result = await opened(`http://127.0.0.1:${slow.port}`, temp("zarr-read-empty-"));
      if (!result.ok) throw new Error(result.message);
      expect(result.value.provenance).toBeUndefined();
      expect(result.value.local).toBeUndefined();
    } finally {
      slow.stop(true);
    }
  });

  test("a redirect that leads nowhere is an answer, not offline", async () => {
    const moved = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.redirect(`${closed}/index.json`, 302),
    });
    try {
      const result = await opened(`http://127.0.0.1:${moved.port}`);
      expect(result).toMatchObject({ ok: false, code: "upstream_error" });
    } finally {
      moved.stop(true);
    }
  });
});
