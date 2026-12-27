/**
 * Parity of the local MCP server (ADR 0198 decision 2):
 * `nemar mcp serve` is a second host of the four recording tools,
 * and it answers exactly what the hosted Worker answers.
 *
 * NO MOCKS. Everything is real and local:
 *  - the API is the real catalog route (`registerCatalogRoutes`, `GET /datasets/:id`) over a real
 *    bun:sqlite D1 with every migration applied, served by `Bun.serve()`;
 *  - `zarr.nemar.org` and the data host are the MCP fixture server, serving the same committed
 *    fixtures the Worker suites read (`backend/test/fixtures/mcp/`);
 *  - `nemar mcp serve` is spawned as a real subprocess (`src/index.ts`) with an isolated config
 *    directory and disk cache, and driven by the official SDK client over its stdio transport
 *    (`@modelcontextprotocol/client`).
 *
 * Three "worlds" stand in for the three Worker suites that captured the recording tools' goldens
 * (`mcp-recording-tools`, `mcp-overview`, `mcp-read-window`): their fixtures differ (the overview
 * suite's nm000329 index carries an extra synthetic store; their catalog rows differ), so each
 * golden file is replayed against the world it was captured from. Every golden case runs on a
 * fresh process and a fresh disk cache, as the Worker cases ran on a fresh cache.
 *
 * What is compared: the tool result (`content`, `structuredContent`, `isError`). Not compared:
 * `resultType` and `_meta.serverInfo`, which are the Worker's wire-era envelope and not tool
 * output, and the fixture-server request log, because the CLI reads through its own fetch stack
 * (HEAD size probe, conditional index read) where the Worker read through its zarr sub-app. The one
 * documented difference in a result is the `recipeHint` line the CLI appends to a read recipe: it is
 * asserted present, then removed before comparing.
 *
 * The goldens are replayed twice: with no data root, and with a data root holding a full copy of
 * every dataset that can be downloaded, made by the real downloader from the same indexes. The
 * second replay answers the same values without one request for a chunk, footer, view or parquet
 * file.
 *
 * Two translations make the committed fixtures usable by a subprocess (see
 * `test/helpers/fixture-origin-preload.ts`): the index fixtures name `https://fixture.nemar.test`
 * (the shared schema requires https) and the events.tsv fallback reads `raw.githubusercontent.com`,
 * so the child's `fetch` sends those two origins to the local fixture server.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawn } from "bun";
import {
  type CatalogApi,
  serveCatalogApi,
  workerToolsList,
} from "../backend/test/helpers/catalog-api";
import { freshDb } from "../backend/test/helpers/d1";
import { type FixtureServer, startFixtureServer } from "../backend/test/helpers/fixture-server";
import { datasetNotFoundResult, zarrNotReadyResult } from "../shared/mcp/catalog-row";
import { RECIPE_HINT } from "../src/lib/mcp/server";
import { assertLoopbackApi } from "./helpers/loopback-api";
import { startS3Standin } from "./helpers/s3-standin";
import type { GeneratedStore } from "./helpers/zarr-download-gen";
import { ready as uvReady } from "./helpers/zarr-download-harness";
import { type IndexDoc, downloadCopy, publishIndex } from "./helpers/zarr-mcp-copy";

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
const PRELOAD = join(import.meta.dir, "helpers", "fixture-origin-preload.ts");
const FIXTURES = join(ROOT, "backend", "test", "fixtures", "mcp");
const GOLDENS = join(FIXTURES, "goldens");
const ORIGIN = "https://fixture.nemar.test";

/**
 * The goldens name three catalog-only datasets `nm5006xx`, ids the Worker's tools accept (they check
 * six digits) but the public API refuses (`GET /datasets/:id` answers 400 above 099999, the id cap),
 * so the CLI could never read their rows. They are replayed under in-cap ids with the same rows, and
 * the id is swapped in the golden's args and text; nothing else about a case changes.
 */
const GOLDEN_ID_SWAPS: Array<[string, string]> = [
  ["nm500601", "nm050601"],
  ["nm500602", "nm050602"],
  ["nm500603", "nm050603"],
];
const swapIds = <T>(value: T): T =>
  JSON.parse(
    GOLDEN_ID_SWAPS.reduce((s, [from, to]) => s.replaceAll(from, to), JSON.stringify(value)),
  );

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const fixtureBytes = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(FIXTURES, name)));
const encode = (doc: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(doc));

type Row = Record<string, string | number | null>;

function insertDataset(db: Database, datasetId: string, cols: Row = {}): void {
  const merged: Row = {
    owner_user_id: -1,
    name: datasetId,
    visibility: "public",
    status: "active",
    is_sandbox: 0,
    ...cols,
  };
  const keys = Object.keys(merged);
  db.query(
    `INSERT INTO datasets (dataset_id, ${keys.join(", ")}) VALUES (?, ${keys.map(() => "?").join(", ")})`,
  ).run(datasetId, ...(keys.map((k) => merged[k]) as never[]));
}

// ---------------------------------------------------------------------------
// The CLI under test
// ---------------------------------------------------------------------------

interface World {
  db: Database;
  fixture: FixtureServer;
  api: CatalogApi;
  /** The fixture server by its loopback address (the CLI refuses the name `localhost`). */
  zarrBase: string;
}

interface Cli {
  client: Client;
  /** Anything the transport could not parse as JSON-RPC, and every client-side error. */
  errors: string[];
  stderr: string[];
  cacheDir: string;
  close(): Promise<void>;
}

function childEnv(world: World, cacheDir: string, configDir: string): Record<string, string> {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: configDir,
    TMPDIR: process.env.TMPDIR,
    NO_COLOR: "1",
    NEMAR_CONFIG_DIR: configDir,
    TEST_API_URL: world.api.url,
    NEMAR_ZARR_BASE: world.zarrBase,
    NEMAR_ZARR_DISK_CACHE_DIR: cacheDir,
    NEMAR_ZARR_TEST_FIXTURE_BASE: world.zarrBase,
  };
  assertLoopbackApi(env, "test/mcp-serve.test.ts");
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<
    string,
    string
  >;
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startCli(
  world: World,
  cacheDir = tempDir("mcp-serve-cache-"),
  dataRoot?: string,
): Promise<Cli> {
  const configDir = tempDir("mcp-serve-config-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--preload",
      PRELOAD,
      ENTRY,
      "mcp",
      "serve",
      ...(dataRoot ? ["--data-root", dataRoot] : []),
    ],
    cwd: ROOT,
    env: childEnv(world, cacheDir, configDir),
    stderr: "pipe",
  });
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  const errors: string[] = [];
  const client = new Client({ name: "mcp-serve-test", version: "0" });
  client.onerror = (err) => errors.push(err.message);
  await client.connect(transport);
  return { client, errors, stderr, cacheDir, close: () => client.close() };
}

interface ToolResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

async function call(cli: Cli, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await cli.client.callTool({ name, arguments: args })) as ToolResult;
}

/** A tool result without the Worker's wire-era envelope (`resultType`, `_meta.serverInfo`). */
function toolOutput(result: unknown): unknown {
  const copy = structuredClone(result) as Record<string, unknown> & {
    _meta?: Record<string, unknown>;
  };
  copy.resultType = undefined;
  if (copy._meta) {
    copy._meta["io.modelcontextprotocol/serverInfo"] = undefined;
    if (Object.values(copy._meta).every((v) => v === undefined)) copy._meta = undefined;
  }
  return JSON.parse(JSON.stringify(copy));
}

// ---------------------------------------------------------------------------
// World A: mcp-recording-tools (list_recordings, get_events)
// ---------------------------------------------------------------------------

const V3 = "nm000329";
const V3_COMMIT = "7172d2d492dad63650f80cdb83352a0e9d4420f7";
const CONVERTED_AT = "2026-09-01 12:00:00";
const V1 = "nm000111";
const V1_COMMIT = "510a05377459cf857e60b861ab377bc53b5b5b29";
const PENDING = "nm050601";
const ZERO_STORE_A = "nm050602";
const PRIVATE = "nm050610";
const SANDBOX = "nm050611";
const ARCHIVED = "nm050612";
const EXEMPLAR_SANDBOX = "nm050613";

function startWorld(populate: (db: Database, fixture: FixtureServer) => void): World {
  const db = freshDb();
  const fixture = startFixtureServer();
  populate(db, fixture);
  const api = serveCatalogApi(db);
  return {
    db,
    fixture,
    api,
    zarrBase: fixture.url.replace("localhost", "127.0.0.1"),
  };
}

function stopWorld(world: World): void {
  world.api.stop();
  world.fixture.stop();
  world.db.close();
}

function populateWorldA(db: Database, fixture: FixtureServer): void {
  const v3Raw = readJson(join(FIXTURES, "nm000329-index.json"));
  const v3Index = {
    ...v3Raw,
    data_base: `${ORIGIN}/${V3}/zarr/`,
    contract_base: `${ORIGIN}/${V3}/zarr/`,
    events_parquet: `${ORIGIN}/${V3}/zarr/events.parquet`,
  };
  const v1Raw = readJson(join(FIXTURES, "nm000111-index-v1.json")) as {
    stores: Array<Record<string, unknown>>;
  };
  const v1Index = {
    ...v1Raw,
    stores: [
      ...v1Raw.stores,
      {
        path: "derivatives/mne-bids-pipeline/sub-I003/eeg/sub-I003_task-sleep_desc-clean_eeg.edf",
        zarr: "derivatives/mne-bids-pipeline/sub-I003/eeg/sub-I003_task-sleep_desc-clean_eeg.zarr",
        modalities: ["eeg"],
        groups: [{ name: "eeg_200hz", modality: "EEG", rate: 200, n_channels: 19 }],
      },
    ],
  };
  fixture.files.set(`${V3}/zarr/index.json`, encode(v3Index));
  fixture.files.set(`${V1}/zarr/index.json`, encode(v1Index));
  fixture.files.set(`${V3}/zarr/events.parquet`, fixtureBytes("nm000329-events.parquet"));
  fixture.files.set(
    `nemarDatasets/${V1}/${V1_COMMIT}/sub-I003/eeg/sub-I003_task-sleep_events.tsv`,
    fixtureBytes("nm000111-sub-I003-events.tsv"),
  );

  insertDataset(db, V3, {
    zarr_status: "ready",
    zarr_store_count: (v3Raw as { store_count: number }).store_count,
    zarr_source_commit: V3_COMMIT,
    zarr_converted_at: CONVERTED_AT,
    concept_doi: "10.82901/nemar.nm000329",
    license: "CC-BY-NC-ND-4.0",
  });
  insertDataset(db, V1, {
    zarr_status: "ready",
    zarr_store_count: 7,
    zarr_source_commit: V1_COMMIT,
    zarr_converted_at: CONVERTED_AT,
  });
  insertDataset(db, PENDING, { zarr_status: "pending", zarr_converted_at: CONVERTED_AT });
  insertDataset(db, ZERO_STORE_A, {
    zarr_status: "ready",
    zarr_store_count: 0,
    zarr_converted_at: CONVERTED_AT,
  });
  // Rows the public catalog must not serve to a tool, and one it must.
  const ready = { zarr_status: "ready", zarr_store_count: 3, zarr_converted_at: CONVERTED_AT };
  insertDataset(db, PRIVATE, { ...ready, visibility: "private" });
  insertDataset(db, SANDBOX, { ...ready, is_sandbox: 1 });
  insertDataset(db, ARCHIVED, { ...ready, status: "archived" });
  insertDataset(db, EXEMPLAR_SANDBOX, {
    zarr_status: "pending",
    zarr_converted_at: CONVERTED_AT,
    is_sandbox: 1,
    is_exemplar: 1,
  });
}

// ---------------------------------------------------------------------------
// World B: mcp-overview (render_overview)
// ---------------------------------------------------------------------------

const ZERO_STORE_B = "nm050603";
const FIRST_STORE_ZARR = "sub-1/ses-0/eeg/sub-1_ses-0_task-imagery_acq-calibration_run-0_eeg.zarr";
const MULTI_CHUNK_STORE_ZARR = "synthetic/multichunk_test_store.zarr";
const MULTI_CHUNK_GROUP = "synthetic_group";
const MEG_ID = "on003392";
const MEG_STORE_ZARR = "sub-01/meg/sub-01_task-localizer_meg.zarr";
const MEG_GROUP = "meg_250hz";

function populateWorldB(db: Database, fixture: FixtureServer): void {
  const v3Raw = readJson(join(FIXTURES, "nm000329-index.json")) as {
    store_count: number;
    stores: unknown[];
  };
  const multiChunkStore = {
    path: "synthetic/multichunk_test_store_eeg.edf",
    zarr: MULTI_CHUNK_STORE_ZARR,
    source_tree: "raw",
    derived: false,
    modalities: ["eeg"],
    groups: [
      {
        name: MULTI_CHUNK_GROUP,
        modality: "EEG",
        rate: 250,
        n_channels: 4,
        n_samples: 468,
        duration_s: 468 / 250,
        n_view_levels: 1,
        view_chunk_columns: 50,
      },
    ],
  };
  fixture.files.set(
    `${V3}/zarr/index.json`,
    encode({
      ...v3Raw,
      data_base: `${ORIGIN}/${V3}/zarr/`,
      contract_base: `${ORIGIN}/${V3}/zarr/`,
      events_parquet: `${ORIGIN}/${V3}/zarr/events.parquet`,
      stores: [...v3Raw.stores, multiChunkStore],
    }),
  );
  fixture.files.set(
    `${V1}/zarr/index.json`,
    encode(readJson(join(FIXTURES, "nm000111-index-v1.json"))),
  );
  for (const level of [5, 4]) {
    fixture.files.set(
      `${V3}/zarr/${FIRST_STORE_ZARR}/eeg_250hz/view/${level}/c/0/0/0`,
      fixtureBytes(`nm000329-view${level}-c-0-0-0.bin`),
    );
  }
  for (let k = 0; k < 3; k++) {
    fixture.files.set(
      `${V3}/zarr/${MULTI_CHUNK_STORE_ZARR}/${MULTI_CHUNK_GROUP}/view/1/c/0/0/${k}`,
      fixtureBytes(`nm000329-synthetic-multichunk-view1-c-0-0-${k}.bin`),
    );
  }

  const megSlice = readJson(
    join(ROOT, "test", "fixtures", "zarr-index-on003392-meg-sss-slice.json"),
  ) as {
    source_commit: string;
    doi: string;
    license: string;
    stores: Array<{ groups: Array<Record<string, unknown>> } & Record<string, unknown>>;
  };
  const megStoreRaw = megSlice.stores[0];
  const megStore = {
    ...megStoreRaw,
    groups: [
      {
        ...megStoreRaw.groups[0],
        n_channels: 8,
        n_samples: 8500,
        n_view_levels: 3,
        view_chunk_columns: 1024,
      },
    ],
  };
  fixture.files.set(
    `${MEG_ID}/zarr/index.json`,
    encode({
      ...megSlice,
      data_base: `${ORIGIN}/${MEG_ID}/zarr/`,
      contract_base: `${ORIGIN}/${MEG_ID}/zarr/`,
      events_parquet: undefined,
      stores: [megStore],
    }),
  );
  fixture.files.set(
    `${MEG_ID}/zarr/${MEG_STORE_ZARR}/${MEG_GROUP}/view/3/c/0/0/0`,
    fixtureBytes("on003392-synthetic-meg-view3-c-0-0-0.bin"),
  );

  // This suite's rows carry no conversion stamp, no DOI and no licence (as in mcp-overview).
  insertDataset(db, V3, {
    zarr_status: "ready",
    zarr_store_count: v3Raw.store_count,
    zarr_source_commit: V3_COMMIT,
  });
  insertDataset(db, V1, {
    zarr_status: "ready",
    zarr_store_count: 6,
    zarr_source_commit: V1_COMMIT,
  });
  insertDataset(db, ZERO_STORE_B, { zarr_status: "ready", zarr_store_count: 0 });
  insertDataset(db, MEG_ID, {
    zarr_status: "ready",
    zarr_store_count: 1,
    zarr_source_commit: megSlice.source_commit,
    concept_doi: megSlice.doi,
    license: megSlice.license,
  });
}

// ---------------------------------------------------------------------------
// World C: mcp-read-window (the synthetic sharded store nm099500)
// ---------------------------------------------------------------------------

const SHARD_ID = "nm099500";
const SHARD_COMMIT = "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1";
const SHARD_ZARR = "sub-synth/eeg/sub-synth_task-shardtest_eeg.zarr";
const SHARD_GROUP = "eeg_250hz";

function populateWorldC(db: Database, fixture: FixtureServer): void {
  fixture.files.set(
    `${SHARD_ID}/zarr/index.json`,
    encode({
      ...readJson(join(FIXTURES, "nm099500-index-v3.json")),
      data_base: `${ORIGIN}/${SHARD_ID}/zarr/`,
      contract_base: `${ORIGIN}/${SHARD_ID}/zarr/`,
    }),
  );
  const level0 = `${SHARD_ID}/zarr/${SHARD_ZARR}/${SHARD_GROUP}/0`;
  fixture.files.set(`${level0}/zarr.json`, fixtureBytes("nm099500-level0-zarr.json"));
  fixture.files.set(`${level0}/c/0/0`, fixtureBytes("nm099500-shard-0.bin"));
  fixture.files.set(`${level0}/c/0/1`, fixtureBytes("nm099500-shard-1.bin"));
  insertDataset(db, SHARD_ID, {
    zarr_status: "ready",
    zarr_store_count: 1,
    zarr_source_commit: SHARD_COMMIT,
  });
}

/** The decoded window: bytes_read differs on a repeat (cached array metadata is not re-read). */
function valuesOf(result: ToolResult): unknown {
  const s = result.structuredContent as { values: unknown; channels: unknown; mode: string };
  return { mode: s.mode, channels: s.channels, values: s.values };
}

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

/** The hooks are synchronous (three migrated databases, three servers, then removing every temp
 *  dir), so a loaded machine stretches them far past bun's 5 s default; nothing in them waits on a
 *  child, a port or the network, so this bounds slow work, not a hang. */
const HOOK_TIMEOUT_MS = 120_000;

let worldA: World;
let worldB: World;
let worldC: World;

beforeAll(() => {
  worldA = startWorld(populateWorldA);
  worldB = startWorld(populateWorldB);
  worldC = startWorld(populateWorldC);
}, HOOK_TIMEOUT_MS);

afterAll(() => {
  for (const world of [worldA, worldB, worldC]) {
    try {
      stopWorld(world);
    } catch {
      // A world that never started (its setup threw) has nothing to stop; the others still do.
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}, HOOK_TIMEOUT_MS);

type GoldenCase = { tool?: string; args: Record<string, unknown>; result: Record<string, unknown> };

const GOLDEN_FILES: Array<{ file: string; world: () => World; tool?: string }> = [
  { file: join(GOLDENS, "list-recordings.json"), world: () => worldA },
  { file: join(GOLDENS, "get-events.json"), world: () => worldA },
  { file: join(GOLDENS, "render-overview.json"), world: () => worldB },
  {
    file: join(FIXTURES, "nm099500-read-window-golden.json"),
    world: () => worldC,
    tool: "read_window",
  },
];

describe("nemar mcp serve: the four recording tools", () => {
  test("tools/list is the Worker's four entries, exactly", async () => {
    const worker = (await workerToolsList(worldA.db, worldA.zarrBase)).filter((t) =>
      ["list_recordings", "get_events", "render_overview", "read_window"].includes(t.name),
    );
    expect(worker.map((t) => t.name)).toEqual([
      "list_recordings",
      "get_events",
      "render_overview",
      "read_window",
    ]);
    const cli = await startCli(worldA);
    try {
      const listed = (await cli.client.listTools()).tools;
      expect(listed.map((t) => t.name)).toEqual(worker.map((t) => t.name));
      for (const w of worker) {
        const t = listed.find((x) => x.name === w.name);
        expect({
          name: t?.name,
          title: t?.title,
          description: t?.description,
          inputSchema: t?.inputSchema,
          outputSchema: t?.outputSchema,
        }).toEqual({
          name: w.name,
          title: w.title,
          description: w.description,
          inputSchema: w.inputSchema,
          outputSchema: w.outputSchema,
        });
      }
      expect(cli.errors).toEqual([]);
    } finally {
      await cli.close();
    }
  }, 60_000);

  for (const { file, world, tool: fixedTool } of GOLDEN_FILES) {
    const golden = readJson(file) as Record<string, GoldenCase>;
    for (const [name, entry] of Object.entries(golden)) {
      test(`${name}: the CLI's result equals the Worker's golden`, async () => {
        const toolName = entry.tool ?? fixedTool;
        if (!toolName) throw new Error(`golden case ${name} names no tool`);
        const cli = await startCli(world());
        try {
          const actual = await call(cli, toolName, swapIds(entry.args));
          const expected = swapIds(entry.result) as {
            content: Array<Record<string, unknown>>;
          };
          const actualOutput = toolOutput(actual) as {
            content: Array<{ type: string; text?: string }>;
          };

          // A read recipe is the one response with a documented difference: one extra text block.
          const isRecipe =
            toolName === "read_window" &&
            (entry.result.structuredContent as { mode?: string } | undefined)?.mode === "recipe";
          if (isRecipe) {
            expect(actualOutput.content.length).toBe(expected.content.length + 1);
            expect(actualOutput.content.at(-1)).toEqual({ type: "text", text: RECIPE_HINT });
            actualOutput.content = actualOutput.content.slice(0, -1);
          } else {
            expect(JSON.stringify(actualOutput.content)).not.toContain("nemar zarr download");
          }

          expect(actualOutput).toEqual(toolOutput(swapIds(entry.result)) as typeof actualOutput);
          expect(JSON.stringify(actualOutput)).toBe(
            JSON.stringify(toolOutput(swapIds(entry.result))),
          );
          expect(cli.errors).toEqual([]);
        } finally {
          await cli.close();
        }
      }, 60_000);
    }
  }
});

// ---------------------------------------------------------------------------
// The goldens again, with a full downloaded copy
// ---------------------------------------------------------------------------

/** Small real stores under the index's names: what the tools answer comes from the index, the
 *  committed view chunks, the committed events.parquet and the committed level-0 shards. */
const tiny = (zarr: string, over: Partial<GeneratedStore> = {}): GeneratedStore => ({
  zarr,
  channels: 4,
  samples: 400,
  chunk_samples: 100,
  shard_samples: 200,
  views: [1],
  ...over,
});

/** A view level the index describes as three chunks, so the downloader fetches all three. */
const THREE_CHUNKS = encode({
  zarr_format: 3,
  node_type: "array",
  shape: [2, 4, 117],
  data_type: "int16",
  chunk_grid: { name: "regular", configuration: { chunk_shape: [2, 4, 50] } },
  chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
  fill_value: 0,
  codecs: [{ name: "bytes", configuration: { endian: "little" } }],
});

/** Download what the worlds serve (their indexes, with the objects on an S3 stand-in). */
async function downloadWorlds(root: string): Promise<void> {
  const served = (world: World, id: string): IndexDoc =>
    JSON.parse(new TextDecoder().decode(world.fixture.files.get(`${id}/zarr/index.json`)));
  const stand = await startS3Standin();
  try {
    const publish = async (
      index: IndexDoc,
      stores: GeneratedStore[],
      overlays: Record<string, Uint8Array>,
    ) => {
      publishIndex(stand, index, { stores, overlays });
      await downloadCopy(stand, root, index.dataset_id);
    };
    const v3 = served(worldB, V3);
    await publish(
      v3,
      v3.stores.map(({ zarr }) =>
        zarr === MULTI_CHUNK_STORE_ZARR
          ? tiny(zarr, { group: MULTI_CHUNK_GROUP })
          : tiny(zarr, zarr === FIRST_STORE_ZARR ? { views: [1, 2, 3, 4, 5] } : {}),
      ),
      {
        "events.parquet": fixtureBytes("nm000329-events.parquet"),
        ...Object.fromEntries(
          [5, 4].map((level) => [
            `${FIRST_STORE_ZARR}/eeg_250hz/view/${level}/c/0/0/0`,
            fixtureBytes(`nm000329-view${level}-c-0-0-0.bin`),
          ]),
        ),
        [`${MULTI_CHUNK_STORE_ZARR}/${MULTI_CHUNK_GROUP}/view/1/zarr.json`]: THREE_CHUNKS,
        ...Object.fromEntries(
          [0, 1, 2].map((k) => [
            `${MULTI_CHUNK_STORE_ZARR}/${MULTI_CHUNK_GROUP}/view/1/c/0/0/${k}`,
            fixtureBytes(`nm000329-synthetic-multichunk-view1-c-0-0-${k}.bin`),
          ]),
        ),
      },
    );
    await publish(
      served(worldB, MEG_ID),
      [tiny(MEG_STORE_ZARR, { group: MEG_GROUP, views: [1, 2, 3] })],
      {
        [`${MEG_STORE_ZARR}/${MEG_GROUP}/view/3/c/0/0/0`]: fixtureBytes(
          "on003392-synthetic-meg-view3-c-0-0-0.bin",
        ),
      },
    );
    const level0 = `${SHARD_ZARR}/${SHARD_GROUP}/0`;
    await publish(served(worldC, SHARD_ID), [tiny(SHARD_ZARR)], {
      [`${level0}/zarr.json`]: fixtureBytes("nm099500-level0-zarr.json"),
      [`${level0}/c/0/0`]: fixtureBytes("nm099500-shard-0.bin"),
      [`${level0}/c/0/1`]: fixtureBytes("nm099500-shard-1.bin"),
    });
  } finally {
    stand.stop();
  }
}

type Golden = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown> & {
    envelope?: Record<string, unknown>;
    recipe?: Record<string, unknown> & { how_to: Record<string, string> };
  };
  isError?: boolean;
};

describe.skipIf(!uvReady)("nemar mcp serve: the goldens over a full downloaded copy", () => {
  let dataRoot = "";
  beforeAll(async () => {
    dataRoot = tempDir("mcp-serve-data-root-");
    await downloadWorlds(dataRoot);
  }, HOOK_TIMEOUT_MS * 2);

  for (const { file, world, tool: fixedTool } of GOLDEN_FILES) {
    const golden = readJson(file) as Record<string, GoldenCase>;
    for (const [name, entry] of Object.entries(golden)) {
      test(`${name}: the same values, read from the copy`, async () => {
        const toolName = (entry.tool ?? fixedTool) as string;
        const cli = await startCli(world(), undefined, dataRoot);
        try {
          world().fixture.requestLog.length = 0;
          const actual = toolOutput(await call(cli, toolName, swapIds(entry.args))) as Golden;
          const expected = toolOutput(swapIds(entry.result)) as Golden;
          const id = swapIds(entry.args).dataset_id as string;
          const copied = [V3, MEG_ID, SHARD_ID].includes(id);
          // A read is a chunk, footer, view or parquet request; list_recordings reads none.
          const read = copied && !expected.isError && toolName !== "list_recordings";
          if (copied) {
            expect(
              world()
                .fixture.requestLog.map((r) => r.url)
                .filter((url) => url.startsWith(`${id}/`) && !url.endsWith("/index.json")),
            ).toEqual([]);
          }

          if (read) {
            const source = actual.structuredContent?.envelope?.source as Record<string, unknown>;
            expect(source).toMatchObject({ kind: "local", data_root: dataRoot });
            expect(actual.content.at(-1)?.text).toStartWith(
              `Read from the downloaded copy, version ${source.version_id}, data root ${dataRoot} `,
            );
            // Take away what the copy adds; what is left is the golden.
            actual.content.pop();
            const output = actual.structuredContent as NonNullable<Golden["structuredContent"]>;
            const text = actual.content.find((c) => c.text === JSON.stringify(output));
            output.envelope = { ...output.envelope, source: undefined };
            if (output.recipe) {
              expect(output.recipe.local).toMatchObject({ version_id: source.version_id });
              output.recipe.local = undefined;
              output.recipe.how_to.python_zarr = (
                expected.structuredContent?.recipe as { how_to: Record<string, string> }
              ).how_to.python_zarr as string;
            }
            if (text) text.text = JSON.stringify(output);
          } else if (actual.structuredContent?.recipe) {
            throw new Error("a recipe over a full copy must read it");
          }
          expect(JSON.parse(JSON.stringify(actual))).toEqual(expected as never);
          expect(cli.errors).toEqual([]);
        } finally {
          await cli.close();
        }
      }, 60_000);
    }
  }
});

describe("nemar mcp serve: the public-row filter", () => {
  const notFound = (id: string) => toolOutput(datasetNotFoundResult(id));

  for (const [label, id] of [
    ["a private dataset", PRIVATE],
    ["a sandbox dataset that is not an exemplar", SANDBOX],
    ["an archived dataset", ARCHIVED],
    ["an unknown dataset", "nm599998"],
  ] as const) {
    test(`${label} answers the hosted not-found error`, async () => {
      const cli = await startCli(worldA);
      try {
        for (const [tool, args] of [
          ["list_recordings", { dataset_id: id }],
          ["get_events", { dataset_id: id, recording: "x.zarr" }],
          ["render_overview", { dataset_id: id, recording: "x.zarr" }],
          ["read_window", { dataset_id: id, recording: "x.zarr", start_s: 0, duration_s: 1 }],
        ] as const) {
          const result = await call(cli, tool, args);
          expect(result.isError).toBe(true);
          expect((toolOutput(result) as { content: unknown }).content).toEqual(
            (notFound(id) as { content: unknown }).content,
          );
        }
      } finally {
        await cli.close();
      }
    }, 60_000);
  }

  test("a dataset that is not converted yet answers the hosted not-ready error", async () => {
    const cli = await startCli(worldA);
    try {
      const row = (id: string) => ({
        dataset_id: id,
        concept_doi: null,
        license: null,
        zarr_status: "pending",
        zarr_store_count: null,
        zarr_source_commit: null,
        zarr_converted_at: CONVERTED_AT,
        zarr_verify_status: null,
      });
      // The exemplar sandbox row passes the filter, so it is "not ready", not "not found".
      for (const id of [PENDING, EXEMPLAR_SANDBOX]) {
        const result = await call(cli, "list_recordings", { dataset_id: id });
        expect(result.isError).toBe(true);
        expect(toolOutput(result)).toEqual(
          toolOutput({ ...zarrNotReadyResult(id, row(id)) }) as never,
        );
      }
    } finally {
      await cli.close();
    }
  }, 60_000);
});

describe("nemar mcp serve: caches and conditional reads", () => {
  const TASTE = {
    dataset_id: SHARD_ID,
    recording: SHARD_ZARR,
    start_s: 1,
    duration_s: 2,
    channels: [0, 1, 2, 3],
    taste: true,
  };

  test("a repeated taste read sends no range request", async () => {
    const cli = await startCli(worldC);
    try {
      worldC.fixture.requestLog.length = 0;
      const first = await call(cli, "read_window", TASTE);
      expect(first.isError).not.toBe(true);
      const firstRanges = worldC.fixture.requestLog.filter((r) => r.range !== "");
      expect(firstRanges.length).toBeGreaterThan(0);

      worldC.fixture.requestLog.length = 0;
      const second = await call(cli, "read_window", TASTE);
      expect(valuesOf(second)).toEqual(valuesOf(first) as never);
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "")).toEqual([]);
    } finally {
      await cli.close();
    }
  }, 60_000);

  test("a new process reads the same window from the disk cache", async () => {
    const cacheDir = tempDir("mcp-serve-shared-cache-");
    const first = await startCli(worldC, cacheDir);
    let expected: unknown;
    try {
      expected = valuesOf(await call(first, "read_window", TASTE));
    } finally {
      await first.close();
    }
    const second = await startCli(worldC, cacheDir);
    try {
      worldC.fixture.requestLog.length = 0;
      expect(valuesOf(await call(second, "read_window", TASTE))).toEqual(expected as never);
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "")).toEqual([]);
    } finally {
      await second.close();
    }
  }, 60_000);

  test("a second index.json read sends If-None-Match and gets 304", async () => {
    const indexKey = `${SHARD_ID}/zarr/index.json`;
    const recipe = { dataset_id: SHARD_ID, recording: SHARD_ZARR, start_s: 0, duration_s: 2 };
    worldC.fixture.honorIfNoneMatch = true;
    const cli = await startCli(worldC);
    try {
      worldC.fixture.requestLog.length = 0;
      const first = await call(cli, "read_window", recipe);
      const second = await call(cli, "read_window", recipe);
      const reads = worldC.fixture.requestLog.filter((r) => r.url === indexKey);
      expect(reads.length).toBe(2);
      expect(reads[0].ifNoneMatch).toBe("");
      expect(reads[0].status).toBe(200);
      expect(reads[1].ifNoneMatch).toMatch(/^"fixture-/);
      expect(reads[1].status).toBe(304);
      expect(toolOutput(second)).toEqual(toolOutput(first) as never);
      expect(first.isError).not.toBe(true);
    } finally {
      worldC.fixture.honorIfNoneMatch = false;
      await cli.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// A raw JSON-RPC session over the child's pipes (no SDK client), for stdout, shutdown and signals
// ---------------------------------------------------------------------------

interface RawSession {
  child: ReturnType<typeof spawn>;
  send(message: unknown): void;
  /** Resolves with the message answering `id`, or rejects after `timeoutMs`. */
  reply(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** Every non-empty stdout line seen so far. */
  lines: string[];
  stderr(): Promise<string>;
  /** Reads stdout to its end and returns the lines. */
  drain(): Promise<string[]>;
}

function rawSession(
  world: World,
  options: {
    cliArgs?: string[];
    cacheDir?: string;
    exitWatch?: { at?: number };
    stdinFd?: number;
  } = {},
): RawSession {
  const child = spawn({
    cmd: [
      process.execPath,
      "--preload",
      PRELOAD,
      ENTRY,
      ...(options.cliArgs ?? []),
      "mcp",
      "serve",
    ],
    cwd: ROOT,
    env: childEnv(
      world,
      options.cacheDir ?? tempDir("mcp-serve-raw-cache-"),
      tempDir("mcp-serve-raw-config-"),
    ),
    stdin: options.stdinFd ?? "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines: string[] = [];
  const answers = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (m: Record<string, unknown>) => void>();
  const decoder = new TextDecoder();
  let buffered = "";
  const take = (final: boolean): void => {
    let newline = buffered.indexOf("\n");
    while (newline >= 0 || (final && buffered !== "")) {
      const line = newline >= 0 ? buffered.slice(0, newline) : buffered;
      buffered = newline >= 0 ? buffered.slice(newline + 1) : "";
      if (line.trim() !== "") {
        lines.push(line);
        const message = JSON.parse(line) as { id?: number };
        if (typeof message.id === "number") {
          answers.set(message.id, message as Record<string, unknown>);
          waiters.get(message.id)?.(message as Record<string, unknown>);
        }
      }
      newline = buffered.indexOf("\n");
    }
  };
  const pump = (async () => {
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      take(false);
    }
    take(true);
  })();
  const stderrText = new Response(child.stderr as ReadableStream<Uint8Array>).text();
  return {
    child,
    lines,
    send: (message) => {
      (child.stdin as { write(s: string): void }).write(`${JSON.stringify(message)}\n`);
    },
    reply: (id, timeoutMs = 40_000) =>
      new Promise((resolve, reject) => {
        const seen = answers.get(id);
        if (seen) return resolve(seen);
        const timer = setTimeout(() => reject(new Error(`no reply to ${id}`)), timeoutMs);
        waiters.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
      }),
    stderr: () => stderrText,
    drain: async () => {
      await pump;
      return lines;
    },
  };
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "raw-test", version: "0" },
  },
};

const exitedWithin = async (child: RawSession["child"], ms: number): Promise<number | "timeout"> =>
  Promise.race([
    child.exited,
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms)),
  ]);

async function expectOnlyJsonRpc(session: RawSession): Promise<void> {
  session.send(INITIALIZE);
  session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  session.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  session.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "list_recordings", arguments: { dataset_id: PENDING } },
  });
  session.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "list_recordings", arguments: { dataset_id: V3, limit: 2 } },
  });
  for (const id of [1, 2, 3, 4]) await session.reply(id);
  (session.child.stdin as { end(): void }).end();
  expect(await exitedWithin(session.child, 10_000)).toBe(0);
  const lines = await session.drain();
  expect(lines.length).toBeGreaterThanOrEqual(4);
  for (const line of lines) expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe("2.0");
}

describe("nemar mcp serve: stdout", () => {
  test("carries only JSON-RPC, and the server exits when stdin closes", async () => {
    await expectOnlyJsonRpc(rawSession(worldA));
  }, 90_000);

  test("stays JSON-RPC only under --debug", async () => {
    await expectOnlyJsonRpc(rawSession(worldA, { cliArgs: ["--debug"] }));
  }, 90_000);

  test("stays JSON-RPC only when the disk cache directory is refused", async () => {
    // A directory that already holds other files and no cache marker is not the cache's own.
    const foreign = tempDir("mcp-serve-foreign-");
    writeFileSync(join(foreign, "notes.txt"), "not a cache");
    const session = rawSession(worldA, { cacheDir: foreign });
    await expectOnlyJsonRpc(session);
    expect(await session.stderr()).toContain("disk cache");
    expect(readdirSync(foreign)).toEqual(["notes.txt"]);
  }, 90_000);
});

describe("nemar mcp serve: shutdown", () => {
  test("stdin ending right after a request still gets the reply, then exit 0", async () => {
    const session = rawSession(worldC);
    session.send(INITIALIZE);
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    session.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_window", arguments: TASTE_ARGS },
    });
    (session.child.stdin as { end(): void }).end();
    const reply = (await session.reply(2)) as {
      result?: { isError?: boolean; structuredContent?: { mode?: string } };
    };
    expect(reply.result?.isError).not.toBe(true);
    expect(reply.result?.structuredContent?.mode).toBe("taste");
    expect(await exitedWithin(session.child, 10_000)).toBe(0);
  }, 90_000);

  test("a read error on stdin ends the server as the end of stdin does", async () => {
    // A TCP connection as stdin, so that resetting its other end is a real failed read.
    const server = createServer({ pauseOnConnect: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const peer = createConnection((server.address() as AddressInfo).port, "127.0.0.1");
    const [accepted] = (await once(server, "connection")) as [Socket];
    try {
      const { fd } = (accepted as unknown as { _handle: { fd: number } })._handle;
      const session = rawSession(worldC, { stdinFd: fd });
      peer.write(`${JSON.stringify(INITIALIZE)}\n`);
      await session.reply(1);
      // The child has its own descriptor for the connection. Close this process's one: a reset
      // socket reports its error to one reader only, and if that were this process the child
      // would see a plain end of stdin.
      accepted.destroy();
      await once(accepted, "close");
      // Closing it must not have shut the connection down: the child still reads and answers.
      peer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      expect((await session.reply(2)).result).toBeDefined();
      peer.resetAndDestroy();
      expect(await exitedWithin(session.child, 10_000)).toBe(0);
      expect(await session.stderr()).toContain("[nemar mcp] stdin: ECONNRESET");
    } finally {
      accepted.destroy();
      peer.destroy();
      server.close();
    }
  }, 90_000);

  test("several requests and the end of stdin in one write: every request gets its reply", async () => {
    const session = rawSession(worldC);
    const messages = [
      INITIALIZE,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read_window", arguments: TASTE_ARGS },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_recordings", arguments: { dataset_id: SHARD_ID } },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "read_window", arguments: RECIPE_ARGS },
      },
    ];
    const stdin = session.child.stdin as { write(s: string): void; end(): void };
    stdin.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
    stdin.end();
    for (const id of [1, 2, 3, 4, 5]) {
      const reply = (await session.reply(id)) as { result?: { isError?: boolean } };
      expect(reply.result).toBeDefined();
      expect(reply.result?.isError).not.toBe(true);
    }
    expect(await exitedWithin(session.child, 10_000)).toBe(0);
  }, 90_000);

  test("an open modern subscriptions/listen does not hold the drain: stdin ends, exit 0 well under 30 s", async () => {
    const session = rawSession(worldC);
    try {
      // A first message carrying the 2026-07-28 envelope opens a modern-era connection; the entry
      // serves `listen` itself, answering with an acknowledgement notification and no response.
      session.send({
        jsonrpc: "2.0",
        id: 2,
        method: "subscriptions/listen",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
          notifications: { toolsListChanged: true },
        },
      });
      const isAck = (line: string): boolean =>
        (JSON.parse(line) as { method?: string }).method ===
        "notifications/subscriptions/acknowledged";
      const deadline = Date.now() + 30_000;
      while (!session.lines.some(isAck) && Date.now() < deadline) await Bun.sleep(25);
      expect(session.lines.some(isAck)).toBe(true);
      expect(session.lines.some((l) => (JSON.parse(l) as { id?: number }).id === 2)).toBe(false);

      (session.child.stdin as { end(): void }).end();
      expect(await exitedWithin(session.child, 10_000)).toBe(0);
    } finally {
      session.child.kill();
    }
  }, 60_000);

  test("SIGTERM during the stdin-end drain stops promptly with exit 0", async () => {
    const zarr = startFaultProxy(worldC.zarrBase);
    let release: () => void = () => {};
    zarr.hold = {
      when: (req) => req.headers.get("range") !== null,
      until: new Promise<void>((r) => {
        release = r;
      }),
    };
    const session = rawSession({ ...worldC, zarrBase: zarr.url });
    try {
      session.send(INITIALIZE);
      session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      session.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_window", arguments: TASTE_ARGS },
      });
      const deadline = Date.now() + 40_000;
      while (zarr.held === 0 && Date.now() < deadline) await Bun.sleep(25);
      expect(zarr.held).toBeGreaterThan(0);
      (session.child.stdin as { end(): void }).end();
      // The drain is waiting on the held call: the server is still up.
      expect(await exitedWithin(session.child, 500)).toBe("timeout");
      const started = Date.now();
      session.child.kill("SIGTERM");
      expect(await exitedWithin(session.child, 5_000)).toBe(0);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      release();
      session.child.kill("SIGKILL");
      zarr.stop();
    }
  }, 90_000);

  test("SIGTERM stops an idle server promptly", async () => {
    const session = rawSession(worldC);
    session.send(INITIALIZE);
    await session.reply(1);
    const started = Date.now();
    session.child.kill("SIGTERM");
    expect(await exitedWithin(session.child, 5_000)).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Faults: real servers that misbehave, then behave
// ---------------------------------------------------------------------------

interface FaultProxy {
  url: string;
  /** Answers a request itself (a fault) or returns null to pass it to the real server. */
  fault: ((req: Request) => Response | null) | null;
  /** Holds each request `when` accepts until `until` settles, then passes it on. `held` counts them. */
  hold: { when: (req: Request) => boolean; until: Promise<void> } | null;
  held: number;
  stop(): void;
}

function startFaultProxy(target: string): FaultProxy {
  const proxy: FaultProxy = {
    url: "",
    fault: null,
    hold: null,
    held: 0,
    stop: () => {},
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const faulted = proxy.fault?.(req);
      if (faulted) return faulted;
      if (proxy.hold?.when(req)) {
        proxy.held++;
        await proxy.hold.until;
      }
      const url = new URL(req.url);
      return fetch(target + url.pathname + url.search, {
        method: req.method,
        headers: req.headers,
        redirect: "manual",
      });
    },
  });
  proxy.url = `http://127.0.0.1:${server.port}`;
  proxy.stop = () => server.stop(true);
  return proxy;
}

const TASTE_ARGS = {
  dataset_id: SHARD_ID,
  recording: SHARD_ZARR,
  start_s: 1,
  duration_s: 2,
  channels: [0, 1, 2, 3],
  taste: true,
};
const RECIPE_ARGS = { dataset_id: SHARD_ID, recording: SHARD_ZARR, start_s: 0, duration_s: 2 };

const textOf = (result: ToolResult): string =>
  (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");

describe("nemar mcp serve: failing upstreams", () => {
  test("a catalog 500 is an actionable error and the server keeps serving", async () => {
    const catalog = startFaultProxy(worldC.api.url);
    const cli = await startCli({ ...worldC, api: { url: catalog.url, stop: catalog.stop } });
    try {
      catalog.fault = () => new Response("boom", { status: 500 });
      const failed = await call(cli, "list_recordings", { dataset_id: SHARD_ID });
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toMatch(
        /NEMAR catalog answered HTTP 500 for nm099500; try again later/,
      );
      catalog.fault = null;
      expect((await call(cli, "read_window", RECIPE_ARGS)).isError).not.toBe(true);
    } finally {
      await cli.close();
      catalog.stop();
    }
  }, 60_000);

  test("a catalog 200 with a malformed body names the dataset and the catalog", async () => {
    const catalog = startFaultProxy(worldC.api.url);
    const cli = await startCli({ ...worldC, api: { url: catalog.url, stop: catalog.stop } });
    try {
      catalog.fault = () =>
        new Response("{not json", { status: 200, headers: { "content-type": "application/json" } });
      const failed = await call(cli, "list_recordings", { dataset_id: SHARD_ID });
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toMatch(/NEMAR catalog's answer for nm099500 was not valid JSON/);
      expect(textOf(failed)).not.toMatch(/^SyntaxError/);
      catalog.fault = null;
      expect((await call(cli, "read_window", RECIPE_ARGS)).isError).not.toBe(true);
    } finally {
      await cli.close();
      catalog.stop();
    }
  }, 60_000);

  test("the Zarr host answering 503 for index.json is an actionable error", async () => {
    const zarr = startFaultProxy(worldC.zarrBase);
    const cli = await startCli({ ...worldC, zarrBase: zarr.url });
    try {
      zarr.fault = (req) =>
        req.url.endsWith("/index.json") ? new Response(null, { status: 503 }) : null;
      const failed = await call(cli, "read_window", RECIPE_ARGS);
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toContain("503");
      expect(textOf(failed)).toContain("index.json");
      zarr.fault = null;
      expect((await call(cli, "read_window", RECIPE_ARGS)).isError).not.toBe(true);
    } finally {
      await cli.close();
      zarr.stop();
    }
  }, 60_000);

  test("the Zarr host answering 503 for a range is an actionable error", async () => {
    const zarr = startFaultProxy(worldC.zarrBase);
    const cli = await startCli({ ...worldC, zarrBase: zarr.url });
    try {
      zarr.fault = (req) => (req.headers.get("range") ? new Response(null, { status: 503 }) : null);
      const failed = await call(cli, "read_window", TASTE_ARGS);
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toContain("503");
      zarr.fault = null;
      expect((await call(cli, "read_window", TASTE_ARGS)).isError).not.toBe(true);
    } finally {
      await cli.close();
      zarr.stop();
    }
  }, 60_000);
});

/**
 * `nemar zarr read`, the engine's own command, as a subprocess against the same fixture origin
 * and the same disk-cache directory. Its engine child inherits BUN_* and NEMAR_ZARR_* only, so the
 * fixture-origin preload rides on BUN_OPTIONS.
 */
async function zarrRead(world: World, cacheDir: string, args: Record<string, unknown>) {
  const env = childEnv(world, cacheDir, tempDir("mcp-serve-zarr-read-config-"));
  env.BUN_OPTIONS = `--preload ${PRELOAD}`;
  const child = spawn({
    cmd: [
      process.execPath,
      ENTRY,
      "zarr",
      "read",
      String(args.dataset_id),
      String(args.recording),
      "--start",
      String(args.start_s),
      "--duration",
      String(args.duration_s),
      "--channels",
      (args.channels as number[]).join(","),
      "--json",
    ],
    cwd: ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout as ReadableStream<Uint8Array>).text(),
    new Response(child.stderr as ReadableStream<Uint8Array>).text(),
    child.exited,
  ]);
  return { stdout, stderr, exit };
}

/**
 * A shard the next conversion wrote without its first inner chunk: same size and geometry, but a
 * different footer (16 bytes per inner chunk, offset then length as u64 little-endian, then a crc32c
 * word the readers do not check) with chunk 0 absent. Every chunk of the fixture holds the same
 * values (digital = channel * 100 + sample % 1000), so a chunk moved to another slot would not show
 * in the values; an absent chunk reads as the fill value, which does.
 */
function shardWithoutChunkZero(shard: Uint8Array): Uint8Array {
  const nInner = 4;
  const out = new Uint8Array(shard);
  const footer = out.length - (nInner * 16 + 4);
  out.fill(0xff, footer, footer + 16);
  // The old chunk's bytes are gone too.
  out.fill(0, 0, 352);
  return out;
}

describe("nemar mcp serve shares range cache entries with nemar zarr read", () => {
  const indexKey = `${SHARD_ID}/zarr/index.json`;

  test("a taste read after `nemar zarr read` of the same window sends no range request", async () => {
    const cacheDir = tempDir("mcp-serve-shared-with-zarr-read-");
    worldC.fixture.requestLog.length = 0;
    const read = await zarrRead(worldC, cacheDir, TASTE_ARGS);
    expect(read.stderr).not.toContain("error");
    expect(read.exit).toBe(0);
    const engineRanges = worldC.fixture.requestLog.filter((r) => r.range !== "");
    expect(engineRanges.length).toBeGreaterThan(0);

    const cli = await startCli(worldC, cacheDir);
    try {
      worldC.fixture.requestLog.length = 0;
      const result = await call(cli, "read_window", TASTE_ARGS);
      expect(result.isError).not.toBe(true);
      const mcpRanges = worldC.fixture.requestLog.filter((r) => r.range !== "");
      // Every range the engine already cached is served from disk, whichever host asked first.
      expect(mcpRanges.map((r) => `${r.url} ${r.range}`)).toEqual([]);

      const coldCli = await startCli(worldC);
      try {
        const cold = await call(coldCli, "read_window", TASTE_ARGS);
        // bytes_read counts the bytes the read needed, not the bytes sent: cached or cold, the same.
        expect((result.structuredContent as { bytes_read: number }).bytes_read).toBe(
          (cold.structuredContent as { bytes_read: number }).bytes_read,
        );
      } finally {
        await coldCli.close();
      }
    } finally {
      await cli.close();
    }
  }, 90_000);

  test("the reverse order shares entries as well", async () => {
    const cacheDir = tempDir("mcp-serve-shared-reverse-");
    const cold = await startCli(worldC, cacheDir);
    let coldResult: ToolResult;
    try {
      coldResult = await call(cold, "read_window", TASTE_ARGS);
    } finally {
      await cold.close();
    }
    worldC.fixture.requestLog.length = 0;
    const read = await zarrRead(worldC, cacheDir, TASTE_ARGS);
    expect(read.exit).toBe(0);
    expect(worldC.fixture.requestLog.filter((r) => r.range !== "")).toEqual([]);
    expect((coldResult.structuredContent as { bytes_read: number }).bytes_read).toBeGreaterThan(0);
  }, 90_000);

  test("after a re-conversion the next read fetches the ranges again and returns the new values", async () => {
    const original = worldC.fixture.files.get(indexKey) as Uint8Array;
    const level0 = `${SHARD_ID}/zarr/${SHARD_ZARR}/${SHARD_GROUP}/0`;
    const shard0 = worldC.fixture.files.get(`${level0}/c/0/0`) as Uint8Array;
    const row = worldC.db
      .query("SELECT zarr_converted_at AS at FROM datasets WHERE dataset_id = ?")
      .get(SHARD_ID) as { at: string | null };
    const cli = await startCli(worldC);
    try {
      worldC.fixture.requestLog.length = 0;
      const before = await call(cli, "read_window", TASTE_ARGS);
      expect(before.isError).not.toBe(true);
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "").length).toBeGreaterThan(0);

      // A new conversion: different shard bytes and footer, a new updated_utc in
      // the index, and the catalog row's conversion time moved on with it.
      const doc = JSON.parse(new TextDecoder().decode(original)) as { updated_utc: string };
      worldC.fixture.files.set(
        indexKey,
        encode({ ...doc, updated_utc: `${doc.updated_utc}-reconverted` }),
      );
      worldC.fixture.files.set(`${level0}/c/0/0`, shardWithoutChunkZero(shard0));
      worldC.db
        .query("UPDATE datasets SET zarr_converted_at = ? WHERE dataset_id = ?")
        .run("2026-10-01 00:00:00", SHARD_ID);

      worldC.fixture.requestLog.length = 0;
      const again = await call(cli, "read_window", TASTE_ARGS);
      expect(again.isError).not.toBe(true);
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "").length).toBeGreaterThan(0);
      // The new bytes, not the old ones from either cache.
      expect(valuesOf(again)).not.toEqual(valuesOf(before));
      const cold = await startCli(worldC);
      try {
        expect(valuesOf(again)).toEqual(valuesOf(await call(cold, "read_window", TASTE_ARGS)));
      } finally {
        await cold.close();
      }

      // And the new version is cached under its own label.
      worldC.fixture.requestLog.length = 0;
      const third = await call(cli, "read_window", TASTE_ARGS);
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "")).toEqual([]);
      expect(valuesOf(third)).toEqual(valuesOf(again));
    } finally {
      worldC.fixture.files.set(indexKey, original);
      worldC.fixture.files.set(`${level0}/c/0/0`, shard0);
      worldC.db
        .query("UPDATE datasets SET zarr_converted_at = ? WHERE dataset_id = ?")
        .run(row.at, SHARD_ID);
      await cli.close();
    }
  }, 90_000);
});

/** Overwrites the body of every disk-cache entry holding a chunk `Range` read (not a shard
 *  footer's suffix range), keeping its length, so the entry still passes the cache's own checks
 *  and only the decoder can tell. Returns the count. */
function corruptCachedRanges(cacheDir: string): number {
  let corrupted = 0;
  for (const sub of readdirSync(cacheDir)) {
    const subPath = join(cacheDir, sub);
    if (!statSync(subPath).isDirectory()) continue;
    for (const name of readdirSync(subPath)) {
      const file = join(subPath, name);
      const data = readFileSync(file);
      if (data.subarray(0, 4).toString("ascii") !== "NZC1") continue;
      const keyLength = data.readUInt32LE(4);
      const key = data.subarray(12, 12 + keyLength).toString();
      if (!key.includes("/zarr/") || !/\nbytes=\d/.test(key)) continue;
      data.fill(0xab, 12 + keyLength);
      writeFileSync(file, data);
      corrupted++;
    }
  }
  return corrupted;
}

/** Rewrites the body of every disk-cache entry holding a parsed shard footer (the projection
 *  store's `shardidx/` entries), keeping its length: each offset and length of 352 becomes 353, so
 *  the footer still parses and passes the cache's own checks, and only the chunk decode can tell. */
function skewCachedFooters(cacheDir: string): number {
  let skewed = 0;
  for (const sub of readdirSync(cacheDir)) {
    const subPath = join(cacheDir, sub);
    if (!statSync(subPath).isDirectory()) continue;
    for (const name of readdirSync(subPath)) {
      const file = join(subPath, name);
      const data = readFileSync(file);
      if (data.subarray(0, 4).toString("ascii") !== "NZC1") continue;
      const keyLength = data.readUInt32LE(4);
      const key = data.subarray(12, 12 + keyLength).toString();
      if (!key.startsWith("json\n") || !key.includes("shardidx/")) continue;
      const body = data
        .subarray(12 + keyLength)
        .toString()
        .replaceAll("352", "353");
      Buffer.from(body).copy(data, 12 + keyLength);
      writeFileSync(file, data);
      skewed++;
    }
  }
  return skewed;
}

describe("nemar mcp serve repairs a cache entry that does not decode", () => {
  test("the failing read keeps its error text; the next read refetches, and so does zarr read", async () => {
    const cacheDir = tempDir("mcp-serve-repair-");
    const first = await startCli(worldC, cacheDir);
    try {
      expect((await call(first, "read_window", TASTE_ARGS)).isError).not.toBe(true);
    } finally {
      await first.close();
    }
    expect(corruptCachedRanges(cacheDir)).toBeGreaterThan(0);

    const cli = await startCli(worldC, cacheDir);
    try {
      worldC.fixture.requestLog.length = 0;
      const failed = await call(cli, "read_window", TASTE_ARGS);
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toMatch(
        /^read_window could not read (a chunk|the shard index) for recording /,
      );
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "")).toEqual([]);

      worldC.fixture.requestLog.length = 0;
      const repaired = await call(cli, "read_window", TASTE_ARGS);
      expect(repaired.isError).not.toBe(true);
      expect(worldC.fixture.requestLog.filter((r) => r.range !== "").length).toBeGreaterThan(0);
    } finally {
      await cli.close();
    }

    // The same disk cache is whole again for the engine too.
    expect(corruptCachedRanges(cacheDir)).toBeGreaterThan(0);
    const cli2 = await startCli(worldC, cacheDir);
    try {
      expect((await call(cli2, "read_window", TASTE_ARGS)).isError).toBe(true);
    } finally {
      await cli2.close();
    }
    const read = await zarrRead(worldC, cacheDir, TASTE_ARGS);
    expect(read.exit).toBe(0);
  }, 120_000);

  test("a cached shard footer that points at the wrong bytes is dropped too", async () => {
    const cacheDir = tempDir("mcp-serve-repair-footer-");
    const first = await startCli(worldC, cacheDir);
    try {
      expect((await call(first, "read_window", TASTE_ARGS)).isError).not.toBe(true);
    } finally {
      await first.close();
    }
    expect(skewCachedFooters(cacheDir)).toBeGreaterThan(0);

    const cli = await startCli(worldC, cacheDir);
    try {
      const failed = await call(cli, "read_window", TASTE_ARGS);
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toMatch(/^read_window could not read a chunk for recording /);
      // The footer entry is gone from memory and disk: the next read parses the footer again
      // (its bytes are still in the range cache) and returns the real values.
      const repaired = await call(cli, "read_window", TASTE_ARGS);
      expect(repaired.isError).not.toBe(true);
      const cold = await startCli(worldC);
      try {
        expect(valuesOf(repaired)).toEqual(valuesOf(await call(cold, "read_window", TASTE_ARGS)));
      } finally {
        await cold.close();
      }
    } finally {
      await cli.close();
    }

    // Skewed again, and failed once more: the engine reads the same window from the same cache.
    expect(skewCachedFooters(cacheDir)).toBeGreaterThan(0);
    const again = await startCli(worldC, cacheDir);
    try {
      expect((await call(again, "read_window", TASTE_ARGS)).isError).toBe(true);
    } finally {
      await again.close();
    }
    expect((await zarrRead(worldC, cacheDir, TASTE_ARGS)).exit).toBe(0);
  }, 120_000);
});

describe("nemar mcp serve: the kept index follows the host's ETag", () => {
  const indexKey = `${SHARD_ID}/zarr/index.json`;

  test("a 200 with a new ETag replaces the kept copy", async () => {
    const original = worldC.fixture.files.get(indexKey) as Uint8Array;
    worldC.fixture.honorIfNoneMatch = true;
    const cli = await startCli(worldC);
    try {
      worldC.fixture.requestLog.length = 0;
      await call(cli, "read_window", RECIPE_ARGS);
      // Re-conversion: different bytes, so a different ETag.
      worldC.fixture.files.set(indexKey, new Uint8Array([...original, 32]));
      const changed = await call(cli, "read_window", RECIPE_ARGS);
      const again = await call(cli, "read_window", RECIPE_ARGS);
      expect(changed.isError).not.toBe(true);
      const reads = worldC.fixture.requestLog.filter((r) => r.url === indexKey);
      expect(reads.map((r) => r.status)).toEqual([200, 200, 304]);
      expect(reads[1].ifNoneMatch).not.toBe("");
      // The third read asks with the NEW tag, so the kept copy was replaced.
      expect(reads[2].ifNoneMatch).not.toBe(reads[1].ifNoneMatch);
      expect(reads[2].ifNoneMatch).not.toBe("");
      expect(toolOutput(again)).toEqual(toolOutput(changed) as never);
    } finally {
      worldC.fixture.files.set(indexKey, original);
      worldC.fixture.honorIfNoneMatch = false;
      await cli.close();
    }
  }, 60_000);

  test("a 404 after a kept copy drops it and answers not found", async () => {
    const original = worldC.fixture.files.get(indexKey) as Uint8Array;
    worldC.fixture.honorIfNoneMatch = true;
    const cli = await startCli(worldC);
    try {
      expect((await call(cli, "read_window", RECIPE_ARGS)).isError).not.toBe(true);
      worldC.fixture.files.delete(indexKey);
      const gone = await call(cli, "read_window", RECIPE_ARGS);
      expect(gone.isError).toBe(true);
      worldC.fixture.files.set(indexKey, original);
      worldC.fixture.requestLog.length = 0;
      expect((await call(cli, "read_window", RECIPE_ARGS)).isError).not.toBe(true);
      const reads = worldC.fixture.requestLog.filter((r) => r.url === indexKey);
      // The dropped copy sends no If-None-Match, so the host answers 200, not 304.
      expect(reads.map((r) => [r.ifNoneMatch, r.status])).toEqual([["", 200]]);
    } finally {
      worldC.fixture.files.set(indexKey, original);
      worldC.fixture.honorIfNoneMatch = false;
      await cli.close();
    }
  }, 60_000);
});
