/**
 * Gate G4b (ADR 0196, epic #20 phase 4.2): the recording tools over a downloaded copy.
 *
 * NO MOCKS. The dataset is real zarr-python stores under three names of nm000329, with that
 * dataset's real `events.parquet` and a real view chunk, published on the S3 stand-in, which is
 * also the Zarr host `nemar mcp serve` reads. The copy is made by the real downloader, the catalog
 * is the real route over a real D1, and the server is a real subprocess driven over stdio.
 * "Offline" is a port nothing listens on.
 *
 * The live index must name an https `data_base`, so after the download it is served with
 * `https://fixture.nemar.test` URLs, which the preload sends back to the stand-in
 * (`helpers/fixture-origin-preload.ts`, as in `mcp-serve.test.ts`).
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
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type CatalogApi, serveCatalogApi } from "../backend/test/helpers/catalog-api";
import { freshDb } from "../backend/test/helpers/d1";
import { readWindowOutputSchema } from "../shared/contract/mcp";
import type { ZarrIndex } from "../shared/contract/zarr-index";
import type { RecordingToolDeps } from "../shared/mcp/deps";
import type { IndexReadResult } from "../shared/mcp/index-reader";
import { readWindowOutputSchema4 } from "../shared/mcp/schemas";
import { readWindowTool } from "../shared/mcp/tools/read-window";
import { publicCatalogSource } from "../src/lib/mcp/catalog-source";
import { dataRootCopySource } from "../src/lib/mcp/copy-source";
import { diskProjectionStore } from "../src/lib/mcp/projection-store";
import { RECIPE_HINT } from "../src/lib/mcp/server";
import { createToolFetch } from "../src/lib/mcp/tool-fetch";
import { loopbackIndexSchema } from "../src/lib/zarr-download/index-schema";
import { resolveEngineConfig } from "../src/lib/zarr-engine/engine-config";
import { assertLoopbackApi } from "./helpers/loopback-api";
import { type S3Standin, startS3Standin } from "./helpers/s3-standin";
import { SUBPROCESS_TEST_TIMEOUT_MS, ready } from "./helpers/zarr-download-harness";
import { type IndexDoc, downloadCopy, publishIndex, putIndex } from "./helpers/zarr-mcp-copy";

setDefaultTimeout(SUBPROCESS_TEST_TIMEOUT_MS * 2);

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
const PRELOAD = join(import.meta.dir, "helpers", "fixture-origin-preload.ts");
const ORIGIN = "https://fixture.nemar.test";
const FIXTURES = join(ROOT, "backend", "test", "fixtures", "mcp");
const bytes = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const fixtureIndex = JSON.parse(readFileSync(join(FIXTURES, "nm000329-index.json"), "utf8"));

const ID = "nm000329";
const GROUP = "eeg_250hz";
const [S1, S2, S3] = fixtureIndex.stores.slice(0, 3).map((s: { zarr: string }) => s.zarr) as [
  string,
  string,
  string,
];
const ALL = [S1, S2, S3];
const UPDATED = fixtureIndex.updated_utc as string;
const NEWER = "2026-11-01T00:00:00Z";
const OLDER = "2026-08-01T00:00:00Z";
const root8 = process.getuid?.() === 0;

/** Level 0 holds 200 samples (0.8 s); view level 1 is the 50 columns of the committed chunk. */
const index: IndexDoc = {
  ...fixtureIndex,
  store_count: ALL.length,
  n_recordings: ALL.length,
  discovered_count: ALL.length,
  failure_count: 0,
  pending_count: 0,
  failures: [],
  pending: [],
  stores: fixtureIndex.stores.slice(0, 3).map((s: Record<string, unknown>) => ({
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

const WINDOW = { dataset_id: ID, start_s: 0, duration_s: 0.4 };
const recipeArgs = (recording: string) => ({ ...WINDOW, recording });
const tasteArgs = (recording: string) => ({ ...WINDOW, recording, channels: [0, 2], taste: true });
const eventsArgs = (recording: string) => ({ dataset_id: ID, recording, limit: 5 });
const overviewArgs = (recording: string) => ({ dataset_id: ID, recording, width_px: 50 });

interface ToolResult {
  content: Array<{ type: string; text?: string; data?: string }>;
  structuredContent?: Record<string, unknown> & {
    envelope?: Record<string, unknown>;
    recipe?: Record<string, unknown> & { how_to: Record<string, string> };
  };
  isError?: boolean;
}

interface Mcp {
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  stderr(): string;
  cacheDir: string;
  close(): Promise<void>;
}

const temps: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

/** Every line the server adds about the copy, after a response's own blocks. */
const texts = (result: ToolResult): string => result.content.map((c) => c.text ?? "").join("\n");
const lastText = (result: ToolResult): string => result.content.at(-1)?.text ?? "";

// The hosted server never sends these two fields; both schema copies must still agree on them.
describe("the zod 3 and zod 4 schemas of `local` and `source`", () => {
  const golden = JSON.parse(
    readFileSync(join(FIXTURES, "nm099500-read-window-golden.json"), "utf8"),
  );
  const output = golden.recipe.result.structuredContent;
  const local = {
    path: "/data/nm099500/zarr/v/a.zarr",
    version_id: "v",
    data_root: "/data",
    data_root_source: "config",
  };
  const source = { kind: "local", version_id: "v", data_root: "/data", data_root_source: "env" };
  const withBoth = (l: unknown, so: unknown) => ({
    ...output,
    recipe: { ...output.recipe, local: l },
    envelope: { ...output.envelope, source: so },
  });

  test.each([
    ["both", withBoth(local, source), true],
    ["a remote source", withBoth(undefined, { kind: "remote" }), true],
    ["an offline source", withBoth(local, { ...source, offline: true }), true],
    ["a local without its path", withBoth({ ...local, path: undefined }, source), false],
    ["an unknown root source", withBoth({ ...local, data_root_source: "other" }, source), false],
    ["an unknown kind", withBoth(local, { kind: "cloud" }), false],
  ])("%s", (_name, doc, valid) => {
    expect(readWindowOutputSchema.safeParse(doc).success).toBe(valid);
    expect(readWindowOutputSchema4.safeParse(doc).success).toBe(valid);
  });
});

describe.skipIf(!ready)("the recording tools over a downloaded copy", () => {
  let stand: S3Standin;
  let db: Database;
  let api: CatalogApi;
  let closed = "";
  let served: IndexDoc;
  /** Holds every store. */
  let full = "";
  /** Holds S1 whole and nothing of S2 or S3. */
  let partial = "";
  /** Holds every store's level 0 and no views. */
  let level0Only = "";

  const env = (over: Record<string, string | undefined>, configDir: string, cacheDir: string) => {
    const merged: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: configDir,
      TMPDIR: process.env.TMPDIR,
      NO_COLOR: "1",
      NEMAR_CONFIG_DIR: configDir,
      TEST_API_URL: api.url,
      NEMAR_ZARR_BASE: stand.url,
      NEMAR_ZARR_DISK_CACHE_DIR: cacheDir,
      ...over,
    };
    merged.NEMAR_ZARR_TEST_FIXTURE_BASE = merged.NEMAR_ZARR_BASE;
    assertLoopbackApi(merged, "test/mcp-copy.test.ts");
    return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)) as Record<
      string,
      string
    >;
  };

  interface Options {
    dataRoot?: string;
    env?: Record<string, string | undefined>;
    cacheDir?: string;
  }
  async function start(options: Options = {}): Promise<Mcp> {
    const cacheDir = options.cacheDir ?? temp("mcp-copy-cache-");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--preload",
        PRELOAD,
        ENTRY,
        "mcp",
        "serve",
        ...(options.dataRoot ? ["--data-root", options.dataRoot] : []),
      ],
      cwd: ROOT,
      env: env(options.env ?? {}, temp("mcp-copy-config-"), cacheDir),
      stderr: "pipe",
    });
    const stderr: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    const client = new Client({ name: "mcp-copy-test", version: "0" });
    await client.connect(transport);
    return {
      call: async (name, args) =>
        (await client.callTool({ name, arguments: args })) as unknown as ToolResult,
      stderr: () => stderr.join(""),
      cacheDir,
      close: () => client.close(),
    };
  }

  async function session<T>(options: Options, run: (mcp: Mcp) => Promise<T>): Promise<T> {
    const mcp = await start(options);
    try {
      return await run(mcp);
    } finally {
      await mcp.close();
    }
  }

  const offlineEnv = () => ({ TEST_API_URL: closed, NEMAR_ZARR_BASE: closed });
  /** Requests for anything but `index.json`. */
  const dataRequests = () => stand.requestLog.filter((r) => !r.key.endsWith("/index.json"));
  const versionIn = (dataRoot: string) => readdirSync(join(dataRoot, ID, "zarr"))[0] as string;
  const liveIndex = (): IndexDoc => ({
    ...served,
    data_base: `${ORIGIN}/${ID}/zarr/`,
    contract_base: `${ORIGIN}/${ID}/zarr/`,
    events_parquet: `${ORIGIN}/${ID}/zarr/events.parquet`,
  });
  const serveIndex = (over: Record<string, unknown> = {}) =>
    putIndex(stand, { ...liveIndex(), ...over });
  const filesIn = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => e.name)
      : [];
  const scratchCopy = (from: string): string => {
    const to = temp("mcp-copy-scratch-");
    cpSync(from, to, { recursive: true });
    return to;
  };

  beforeAll(async () => {
    stand = await startS3Standin();
    served = publishIndex(stand, index, {
      stores: ALL.map((zarr, i) => ({
        zarr,
        channels: 4,
        samples: 200,
        chunk_samples: 50,
        shard_samples: 100,
        kind: "smooth",
        seed: i + 1,
        views: [1],
      })),
      overlays: {
        ...Object.fromEntries(
          ALL.map((zarr) => [
            `${zarr}/${GROUP}/view/1/c/0/0/0`,
            bytes("nm000329-synthetic-multichunk-view1-c-0-0-0.bin"),
          ]),
        ),
        "events.parquet": bytes("nm000329-events.parquet"),
      },
    });
    full = temp("mcp-copy-full-");
    await downloadCopy(stand, full, ID);
    partial = temp("mcp-copy-partial-");
    await downloadCopy(stand, partial, ID, { selection: { filters: {}, stores: [S1] } });
    level0Only = temp("mcp-copy-level0-");
    await downloadCopy(stand, level0Only, ID, { level0Only: true });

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
    db?.close();
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    stand.clearFaults();
    serveIndex();
    stand.requestLog.length = 0;
  });

  test("a covered store reads from disk: local recipe, taste, events and overview", async () => {
    const remote = await session({}, async (mcp) => ({
      recipe: await mcp.call("read_window", recipeArgs(S1)),
      taste: await mcp.call("read_window", tasteArgs(S1)),
      events: await mcp.call("get_events", eventsArgs(S1)),
      overview: await mcp.call("render_overview", overviewArgs(S1)),
    }));
    stand.requestLog.length = 0;
    const version = versionIn(full);
    const line = `Read from the downloaded copy, version ${version}, data root ${full} (from --data-root).`;
    const source = {
      kind: "local",
      version_id: version,
      data_root: full,
      data_root_source: "flag",
    };

    await session({ dataRoot: full }, async (mcp) => {
      const recipe = await mcp.call("read_window", recipeArgs(S1));
      const local = recipe.structuredContent?.recipe;
      expect(local?.local).toEqual({
        path: join(full, ID, "zarr", version, S1),
        version_id: version,
        data_root: full,
        data_root_source: "flag",
      });
      expect(local?.how_to.python_zarr).toContain(
        JSON.stringify(join(full, ID, "zarr", version, S1, GROUP, "0")),
      );
      expect(local?.how_to.python_zarr).not.toContain("s3://");
      expect(recipe.structuredContent?.envelope?.source).toEqual(source);
      // No download hint: it is already downloaded.
      expect(recipe.content.map((c) => c.text).slice(1)).toEqual([line]);
      expect(JSON.parse(recipe.content[0]?.text as string)).toEqual(recipe.structuredContent);

      const taste = await mcp.call("read_window", tasteArgs(S1));
      expect(taste.isError).not.toBe(true);
      expect(taste.structuredContent?.values).toEqual(remote.taste.structuredContent?.values);
      expect(taste.structuredContent?.envelope?.source).toEqual(source);
      expect(taste.structuredContent?.recipe?.local).toBeDefined();
      expect(lastText(taste)).toBe(line);

      const events = await mcp.call("get_events", eventsArgs(S1));
      expect(events.structuredContent?.events).toEqual(remote.events.structuredContent?.events);
      expect(events.structuredContent?.envelope?.source).toEqual(source);
      expect(lastText(events)).toBe(line);

      const overview = await mcp.call("render_overview", overviewArgs(S1));
      expect(overview.content[0]?.data).toBe(remote.overview.content[0]?.data as string);
      expect(overview.structuredContent?.chunks_read).toBe(1);
      expect(overview.structuredContent?.envelope?.source).toEqual(source);
      expect(lastText(overview)).toBe(line);
    });
    expect(dataRequests()).toEqual([]);
  });

  test("the local recipe's python_zarr reads the same physical values", async () => {
    await session({ dataRoot: full }, async (mcp) => {
      const recipe = await mcp.call("read_window", recipeArgs(S1));
      const taste = await mcp.call("read_window", tasteArgs(S1));
      const code = recipe.structuredContent?.recipe?.how_to.python_zarr as string;
      const script = [
        "start_sample, end_sample = 0, 100",
        code,
        "import json",
        'scale = arr.attrs["scale"]; offset = arr.attrs["offset"]',
        "print(json.dumps([[float(v) * scale[c] + offset[c] for v in window[c]] for c in (0, 2)]))",
      ].join("\n");
      const run = spawnSync(
        "uv",
        ["run", "--no-project", "--python", "3.12", "--with", "zarr", "python", "-I", "-c", script],
        { encoding: "utf8", cwd: temp("mcp-copy-py-") },
      );
      expect(run.status, run.stderr).toBe(0);
      const got = JSON.parse(run.stdout) as number[][];
      const want = taste.structuredContent?.values as number[][];
      expect(got.length).toBe(want.length);
      for (const [c, row] of want.entries()) {
        expect(got[c]?.length).toBe(row.length);
        for (const [i, v] of row.entries()) expect(got[c]?.[i]).toBeCloseTo(v, 3);
      }
    });
  });

  test("nothing from the copy reaches the disk cache, and no remote entry serves it", async () => {
    const cacheDir = temp("mcp-copy-shared-cache-");
    await session({ dataRoot: full, cacheDir }, async (mcp) => {
      await mcp.call("read_window", tasteArgs(S1));
      await mcp.call("get_events", eventsArgs(S1));
      await mcp.call("render_overview", overviewArgs(S1));
    });
    expect(filesIn(cacheDir)).toEqual([]);

    await session({ cacheDir }, async (mcp) => {
      await mcp.call("render_overview", overviewArgs(S1));
      await mcp.call("get_events", eventsArgs(S1));
    });
    expect(filesIn(cacheDir).length).toBeGreaterThan(0);
    stand.requestLog.length = 0;
    await session({ dataRoot: full, cacheDir }, async (mcp) => {
      // A cache hit would report 0 chunks read.
      const overview = await mcp.call("render_overview", overviewArgs(S1));
      expect(overview.structuredContent?.chunks_read).toBe(1);
    });
    expect(dataRequests()).toEqual([]);
  });

  test("a partial copy: covered stores are local, others remote and say so", async () => {
    const version = versionIn(partial);
    const notYet = (what: string) =>
      `${what} downloaded yet in version ${version} under data root ${partial} (from --data-root), so this answer uses the remote copy.`;
    await session({ dataRoot: partial }, async (mcp) => {
      const covered = await mcp.call("read_window", recipeArgs(S1));
      expect(covered.structuredContent?.recipe?.local).toBeDefined();

      const other = await mcp.call("read_window", recipeArgs(S3));
      expect(other.structuredContent?.recipe?.local).toBeUndefined();
      expect(other.structuredContent?.recipe?.how_to.python_zarr).toContain("s3://");
      expect(other.structuredContent?.envelope?.source).toEqual({ kind: "remote" });
      expect(other.content.map((c) => c.text).slice(1)).toEqual([
        RECIPE_HINT,
        notYet(`Store ${S3} isn't`),
      ]);

      stand.requestLog.length = 0;
      const taste = await mcp.call("read_window", tasteArgs(S3));
      expect(taste.isError).not.toBe(true);
      expect(lastText(taste)).toBe(notYet(`Store ${S3} isn't`));
      expect(dataRequests().length).toBeGreaterThan(0);
    });
  });

  test("render_overview from a level0-only store reads remotely; its level 0 is local", async () => {
    const version = versionIn(level0Only);
    await session({ dataRoot: level0Only }, async (mcp) => {
      stand.requestLog.length = 0;
      const level0 = await mcp.call("read_window", tasteArgs(S2));
      expect(level0.structuredContent?.envelope?.source).toMatchObject({ kind: "local" });
      expect(dataRequests()).toEqual([]);
      const overview = await mcp.call("render_overview", overviewArgs(S2));
      expect(overview.isError).not.toBe(true);
      expect(overview.structuredContent?.envelope?.source).toEqual({ kind: "remote" });
      expect(lastText(overview)).toBe(
        `The overview views of store ${S2} aren't downloaded yet in version ${version} under data root ${level0Only} (from --data-root), so this answer uses the remote copy.`,
      );
      expect(dataRequests().map((r) => r.key)).toEqual([
        `${ID}/zarr/${S2}/${GROUP}/view/1/c/0/0/0`,
      ]);
    });
  });

  test.each([
    ["newer", NEWER],
    ["older than the local one", OLDER],
  ])("a live version %s: the copy is not read and both ids are named", async (_name, updated) => {
    serveIndex({ updated_utc: updated });
    const local = versionIn(full);
    const live = `${updated.replaceAll(":", "")}-${fixtureIndex.source_commit.slice(0, 12)}`;
    const line = `The downloaded copy under data root ${full} (from --data-root) holds a different version (local ${local}, live ${live}), so nothing was read from it and this answer uses the remote copy. Run \`nemar zarr download ${ID} --update\` to read locally, or use the remote recipe (read_window).`;
    stand.requestLog.length = 0;
    await session({ dataRoot: full }, async (mcp) => {
      const recipe = await mcp.call("read_window", recipeArgs(S1));
      expect(recipe.structuredContent?.recipe?.local).toBeUndefined();
      expect(lastText(recipe)).toBe(line);
      expect(recipe.structuredContent?.envelope?.source).toEqual({ kind: "remote" });
      expect(texts(recipe)).not.toContain("older");
      const taste = await mcp.call("read_window", tasteArgs(S1));
      expect(taste.isError).not.toBe(true);
      expect(lastText(taste)).toBe(line);
      for (const [tool, args] of [
        ["get_events", eventsArgs(S1)],
        ["render_overview", overviewArgs(S1)],
      ] as const) {
        const result = await mcp.call(tool, args);
        expect(result.isError).not.toBe(true);
        expect(lastText(result)).toBe(line);
      }
    });
    expect(dataRequests().length).toBeGreaterThan(0);
  });

  test("a malformed live updated_utc reads remotely and opens nothing in the copy", async () => {
    const scratch = scratchCopy(full);
    const version = join(scratch, ID, "zarr", versionIn(scratch));
    if (!root8) chmodSync(join(version, ".nemar/manifest.json"), 0o000);
    serveIndex({ updated_utc: "last Tuesday" });
    stand.requestLog.length = 0;
    await session({ dataRoot: scratch }, async (mcp) => {
      const recipe = await mcp.call("read_window", recipeArgs(S1));
      expect(recipe.isError).not.toBe(true);
      expect(recipe.structuredContent?.recipe?.local).toBeUndefined();
      expect(recipe.structuredContent?.envelope?.source).toBeUndefined();
      expect(recipe.content.map((c) => c.text).slice(1)).toEqual([RECIPE_HINT]);
      const taste = await mcp.call("read_window", tasteArgs(S1));
      expect(taste.isError).not.toBe(true);
      // An attempt to read the manifest would have warned.
      expect(mcp.stderr()).not.toContain("Not reading");
    });
    expect(dataRequests().length).toBeGreaterThan(0);
  });

  const CALLS = [
    ["list_recordings", { dataset_id: ID }],
    ["read_window", recipeArgs(S1)],
    ["read_window", tasteArgs(S1)],
    ["get_events", eventsArgs(S1)],
    ["render_overview", overviewArgs(S1)],
  ] as const;

  const answers = (mcp: Mcp) =>
    (async () => {
      const out: ToolResult[] = [];
      for (const [tool, args] of CALLS) out.push(await mcp.call(tool, args));
      return out;
    })();

  test.each([404, 403, 500])(
    "a catalog HTTP %i with a full copy is answered as today, the copy unread",
    async (status) => {
      const catalog = Bun.serve({ port: 0, fetch: () => new Response("no", { status }) });
      const scratch = scratchCopy(full);
      const version = join(scratch, ID, "zarr", versionIn(scratch));
      if (!root8) {
        chmodSync(join(version, ".nemar/manifest.json"), 0o000);
        chmodSync(join(version, "index.json"), 0o000);
      }
      try {
        const env = { TEST_API_URL: `http://127.0.0.1:${catalog.port}` };
        const today = await session({ env }, answers);
        stand.requestLog.length = 0;
        const withCopy = await session({ dataRoot: scratch, env }, async (mcp) => {
          const results = await answers(mcp);
          expect(mcp.stderr()).not.toContain("Not reading");
          return results;
        });
        expect(withCopy).toEqual(today);
        for (const result of withCopy) expect(result.isError).toBe(true);
        expect(dataRequests()).toEqual([]);
      } finally {
        catalog.stop(true);
      }
    },
  );

  test("a catalog that answers, then fails, is not offline", async () => {
    const catalog = redirectsToNowhere();
    const scratch = scratchCopy(full);
    const version = join(scratch, ID, "zarr", versionIn(scratch));
    if (!root8) {
      chmodSync(join(version, ".nemar/manifest.json"), 0o000);
      chmodSync(join(version, "index.json"), 0o000);
    }
    try {
      const env = { TEST_API_URL: `http://127.0.0.1:${catalog.port}` };
      const today = await session({ env }, answers);
      stand.requestLog.length = 0;
      const withCopy = await session({ dataRoot: scratch, env }, async (mcp) => {
        const results = await answers(mcp);
        expect(mcp.stderr()).not.toContain("Not reading");
        return results;
      });
      expect(withCopy).toEqual(today);
      for (const result of withCopy) expect(result.isError).toBe(true);
      expect(dataRequests()).toEqual([]);
    } finally {
      catalog.stop(true);
    }
  });

  test.each([404, 403, 500])(
    "an index.json HTTP %i is answered as today, the copy unread",
    async (status) => {
      stand.fault(`${ID}/zarr/index.json`, { kind: "status", status });
      const today = await session({}, answers);
      const withCopy = await session({ dataRoot: full }, answers);
      expect(withCopy).toEqual(today);
      expect(today[1]?.isError).toBe(true);
    },
  );

  /** A server that answers every request with a redirect to a port nothing listens on. */
  const redirectsToNowhere = () =>
    Bun.serve({
      port: 0,
      fetch: (request) => Response.redirect(`${closed}${new URL(request.url).pathname}`, 302),
    });

  test("an index.json that answers, then fails, is not offline", async () => {
    const zarr = redirectsToNowhere();
    const scratch = scratchCopy(full);
    const version = join(scratch, ID, "zarr", versionIn(scratch));
    if (!root8) {
      chmodSync(join(version, ".nemar/manifest.json"), 0o000);
      chmodSync(join(version, "index.json"), 0o000);
    }
    try {
      const env = { NEMAR_ZARR_BASE: `http://127.0.0.1:${zarr.port}` };
      const today = await session({ env }, answers);
      const withCopy = await session({ dataRoot: scratch, env }, async (mcp) => {
        const results = await answers(mcp);
        expect(mcp.stderr()).not.toContain("Not reading");
        return results;
      });
      expect(withCopy).toEqual(today);
      for (const result of withCopy) expect(result.isError).toBe(true);
    } finally {
      zarr.stop(true);
    }
  });

  function expectOffline(result: ToolResult, checks: "neither" | "status"): void {
    const note =
      checks === "neither"
        ? "The network could not be reached, so neither the dataset's public status nor the live version could be checked."
        : "The dataset's public status was checked, but the live version could not be: index.json could not be reached.";
    expect(lastText(result)).toBe(
      `Served offline from the downloaded copy, version ${versionIn(full)}, data root ${full} (from --data-root). ${note}`,
    );
  }

  test.each([
    ["catalog and Zarr host unreachable", "neither"],
    ["only the catalog unreachable", "neither"],
    ["only index.json unreachable", "status"],
  ] as const)(
    "offline (%s): every tool answers from the copy and says so",
    async (name, checks) => {
      const env = name.startsWith("catalog and")
        ? offlineEnv()
        : name.startsWith("only the catalog")
          ? { TEST_API_URL: closed }
          : { NEMAR_ZARR_BASE: closed };
      const online = await session({}, answers);
      stand.requestLog.length = 0;
      await session({ dataRoot: full, env }, async (mcp) => {
        const offline = await answers(mcp);
        for (const result of offline) {
          expect(result.isError, texts(result)).not.toBe(true);
          expectOffline(result, checks);
          expect(result.structuredContent?.envelope?.source).toEqual({
            kind: "local",
            version_id: versionIn(full),
            data_root: full,
            data_root_source: "flag",
            offline: true,
          });
        }
        const [list, recipe, taste, events, overview] = offline as [
          ToolResult,
          ToolResult,
          ToolResult,
          ToolResult,
          ToolResult,
        ];
        expect(list.structuredContent?.recordings).toEqual(
          online[0]?.structuredContent?.recordings,
        );
        expect(recipe.structuredContent?.recipe?.local).toBeDefined();
        expect(taste.structuredContent?.values).toEqual(online[2]?.structuredContent?.values);
        expect(events.structuredContent?.events).toEqual(online[3]?.structuredContent?.events);
        expect(overview.content[0]?.data).toBe(online[4]?.content[0]?.data as string);
        // The catalog's license is known only when the catalog answered.
        expect(recipe.structuredContent?.envelope?.license).toBe(
          checks === "status" ? "CC0" : null,
        );
        expect(filesIn(mcp.cacheDir)).toEqual([]);
      });
      expect(stand.requestLog).toEqual([]);
    },
  );

  test("offline with a partial copy names the recording and version it lacks", async () => {
    const version = versionIn(partial);
    const note = `Served offline from the downloaded copy, version ${version}, data root ${partial} (from --data-root). The network could not be reached, so neither the dataset's public status nor the live version could be checked.`;
    const lacks = (what: string) => ({
      type: "text",
      text: `${what} of dataset "${ID}" is not downloaded in version ${version}, and the network can't be reached.`,
    });
    await session({ dataRoot: partial, env: offlineEnv() }, async (mcp) => {
      for (const args of [recipeArgs(S3), tasteArgs(S3)]) {
        const result = await mcp.call("read_window", args);
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([lacks(`Recording "${S3}"`), { type: "text", text: note }]);
      }
      // events.parquet is the dataset's one file, whatever stores are downloaded.
      const events = await mcp.call("get_events", eventsArgs(S3));
      expect(events.isError).not.toBe(true);
      expect(lastText(events)).toBe(note);

      const unknown = await mcp.call("read_window", recipeArgs("no/such.zarr"));
      expect(unknown.isError).toBe(true);
      expect(unknown.content[0]?.text).toContain('Recording "no/such.zarr" was not found');
      expect(lastText(unknown)).toBe(note);
    });
  });

  test("offline, the views of a level0-only store are not downloaded", async () => {
    const version = versionIn(level0Only);
    await session({ dataRoot: level0Only, env: offlineEnv() }, async (mcp) => {
      const overview = await mcp.call("render_overview", overviewArgs(S2));
      expect(overview.isError).toBe(true);
      expect(overview.content[0]?.text).toBe(
        `Recording "${S2}" (its overview views) of dataset "${ID}" is not downloaded in version ${version}, and the network can't be reached.`,
      );
      expect(lastText(overview)).toContain(
        `Served offline from the downloaded copy, version ${version}`,
      );
    });
  });

  test("offline without events.parquet, get_events says it is not downloaded", async () => {
    const scratch = scratchCopy(full);
    rmSync(join(scratch, ID, "zarr", versionIn(scratch), "events.parquet"), { force: true });
    await session({ dataRoot: scratch, env: offlineEnv() }, async (mcp) => {
      const events = await mcp.call("get_events", eventsArgs(S1));
      expect(events.isError).toBe(true);
      expect(events.content[0]?.text).toBe(
        `events.parquet for recording "${S1}" of dataset "${ID}" is not downloaded in version ${versionIn(scratch)}, and the network can't be reached.`,
      );
    });
    stand.requestLog.length = 0;
    await session({ dataRoot: scratch }, async (mcp) => {
      const events = await mcp.call("get_events", eventsArgs(S1));
      expect(events.isError).not.toBe(true);
      expect(lastText(events)).toContain("events.parquet isn't downloaded yet in version");
      expect(dataRequests().length).toBeGreaterThan(0);
    });
  });

  test("offline, a dataset with no events.parquet is told so, not that it is missing", async () => {
    const scratch = scratchCopy(full);
    const path = join(scratch, ID, "zarr", versionIn(scratch), "index.json");
    const { events_parquet: _omitted, ...doc } = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(`${path}.new`, JSON.stringify(doc));
    renameSync(`${path}.new`, path);
    await session({ dataRoot: scratch, env: offlineEnv() }, async (mcp) => {
      const events = await mcp.call("get_events", eventsArgs(S1));
      expect(events.isError).toBe(true);
      expect(events.content[0]?.text).toBe(
        `Dataset "${ID}" has no events.parquet (its events come from the repository's events.tsv), and the network can't be reached.`,
      );
      expect(lastText(events)).toContain("Served offline from the downloaded copy");
    });
  });

  test("offline with no copy of the dataset: the same errors as with no data root", async () => {
    const empty = temp("mcp-copy-empty-");
    mkdirSync(join(empty, "nm000111"));
    for (const env of [offlineEnv(), { TEST_API_URL: closed }, { NEMAR_ZARR_BASE: closed }]) {
      const today = await session({ env, cacheDir: temp("mcp-copy-c1-") }, answers);
      const withRoot = await session(
        { dataRoot: empty, env, cacheDir: temp("mcp-copy-c2-") },
        answers,
      );
      expect(withRoot).toEqual(today);
      expect(today[1]?.isError).toBe(true);
    }
  });

  test("a copy with no usable version changes nothing, offline or with no index", async () => {
    const scratch = scratchCopy(full);
    const manifest = join(scratch, ID, "zarr", versionIn(scratch), ".nemar/manifest.json");
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    writeFileSync(`${manifest}.new`, JSON.stringify({ ...doc, superseded_by: doc.version_id }));
    renameSync(`${manifest}.new`, manifest);
    for (const env of [offlineEnv(), { NEMAR_ZARR_BASE: closed }]) {
      const today = await session({ env }, answers);
      const withRoot = await session({ dataRoot: scratch, env }, answers);
      expect(withRoot).toEqual(today);
    }
  });

  test("after a repair, the next call reads the version again, not its cache", async () => {
    const scratch = scratchCopy(full);
    const version = join(scratch, ID, "zarr", versionIn(scratch));
    const key = `${S1}/${GROUP}/view/1/c/0/0/0`;
    // A valid view chunk with other samples (2 rows x 4 channels x 50 columns), put in place
    // of the downloaded one.
    const encode = [
      "import sys, numpy as np",
      "from numcodecs import Blosc",
      'codec = Blosc(cname="zstd", clevel=5, shuffle=1)',
      'sys.stdout.buffer.write(codec.encode(np.arange(400, dtype="int16")))',
    ].join("\n");
    const other = spawnSync(
      "uv",
      ["run", "--no-project", "--python", "3.12", "--with", "zarr", "python", "-I", "-c", encode],
      { cwd: temp("mcp-copy-damage-") },
    );
    expect(other.status, other.stderr.toString()).toBe(0);
    writeFileSync(join(version, `${key}.new`), other.stdout);
    renameSync(join(version, `${key}.new`), join(version, key));

    await session({ dataRoot: scratch, env: offlineEnv() }, async (mcp) => {
      const overview = () => mcp.call("render_overview", overviewArgs(S1));
      const damaged = await overview();
      expect(damaged.isError, texts(damaged)).not.toBe(true);
      expect(damaged.structuredContent?.chunks_read).toBe(1);
      // An unchanged manifest keeps the cache.
      expect((await overview()).structuredContent?.chunks_read).toBe(0);

      // The real repair, which needs the stand-in's own URLs in the index.
      putIndex(stand, served);
      await downloadCopy(stand, scratch, ID, { verifyLocal: true });

      const repaired = await overview();
      expect(repaired.structuredContent?.chunks_read).toBe(1);
      expect(repaired.content[0]?.data).not.toBe(damaged.content[0]?.data as string);
      const intact = await session({ dataRoot: full, env: offlineEnv() }, (other) =>
        other.call("render_overview", overviewArgs(S1)),
      );
      expect(repaired.content[0]?.data).toBe(intact.content[0]?.data as string);
    });
  });

  async function standinIndex(zarrBase: string): Promise<IndexReadResult> {
    putIndex(stand, served);
    const response = await fetch(`${zarrBase}/${ID}/zarr/index.json`);
    const doc = loopbackIndexSchema.parse(await response.json()) as ZarrIndex;
    return {
      status: "ok",
      index: doc,
      formatVersion: 3,
      etag: null,
      sourceCommit: doc.source_commit,
      bytes: 0,
    };
  }

  // In process, to clear a store's flag between the read and the re-check.
  function depsWithRepairDuringRead(dataRoot: string, online: boolean): RecordingToolDeps {
    const config = resolveEngineConfig({
      NEMAR_ZARR_BASE: online ? stand.url : closed,
      NEMAR_ZARR_DISK_CACHE_DIR: temp("mcp-copy-inproc-"),
    });
    const copy = dataRootCopySource({ path: dataRoot, source: "env" });
    const manifestPath = join(dataRoot, ID, "zarr", versionIn(dataRoot), ".nemar/manifest.json");
    const clearFlag = () => {
      const doc = JSON.parse(readFileSync(manifestPath, "utf8"));
      for (const s of doc.stores)
        Object.assign(s, { state: "in_progress", level0_complete: false });
      writeFileSync(`${manifestPath}.new`, JSON.stringify(doc));
      renameSync(`${manifestPath}.new`, manifestPath);
    };
    const toolFetch = createToolFetch({ disk: config.diskCache, identityOf: () => undefined });
    return {
      catalog: publicCatalogSource({ apiUrl: online ? api.url : closed }),
      // The shipped source requires an https data_base; in this process there is no preload.
      index: { read: () => standinIndex(config.bases.zarrBase) },
      projections: diskProjectionStore(config.diskCache, () => {}),
      fetch: toolFetch.fetch,
      rawGithubBase: closed,
      datasetOrg: "nemarDatasets",
      copy: {
        holds: (id) => copy.holds(id),
        choose(id, live) {
          const answer = copy.choose(id, live);
          if (answer.kind !== "usable") return answer;
          const read = answer.version.fetch;
          return {
            kind: "usable",
            version: {
              ...answer.version,
              fetch: async (input, init) => {
                const response = await read(input, init);
                clearFlag();
                return response;
              },
            },
          };
        },
      },
    };
  }

  const tasteInput = { ...tasteArgs(S1), channels: [0, 2] };

  test("a flag cleared during an online read discards it and reads remotely", async () => {
    const scratch = scratchCopy(full);
    stand.requestLog.length = 0;
    const { result } = await readWindowTool(depsWithRepairDuringRead(scratch, true), tasteInput);
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { envelope: { source: unknown } }).envelope.source).toEqual(
      {
        kind: "remote",
      },
    );
    expect((result.content.at(-1) as { text: string }).text).toBe(
      "The downloaded copy changed during the read, so this answer uses the remote copy.",
    );
    expect(dataRequests().length).toBeGreaterThan(0);
  });

  test("a flag cleared during an offline read is an error to retry", async () => {
    const scratch = scratchCopy(full);
    const { result } = await readWindowTool(depsWithRepairDuringRead(scratch, false), tasteInput);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toBe(
      "The downloaded copy changed during the read; try again.",
    );
  });

  describe("a data root that is set but wrong stops the server at startup", () => {
    const serve = (args: string[], over: Record<string, string>, config?: string) => {
      const configDir = temp("mcp-copy-wrong-config-");
      if (config !== undefined) {
        writeFileSync(join(configDir, "config.json"), JSON.stringify({ zarrDataRoot: config }));
      }
      return spawnSync(process.execPath, [ENTRY, "mcp", "serve", ...args], {
        cwd: ROOT,
        env: env(over, configDir, temp("mcp-copy-wrong-cache-")),
        encoding: "utf8",
        input: "",
        timeout: 30_000,
      });
    };
    const wrong = (): Array<[string, string, string]> => {
      const dir = temp("mcp-copy-wrong-");
      writeFileSync(join(dir, "file"), "x");
      mkdirSync(join(dir, "locked"), { mode: 0o000 });
      return [
        ["relative", "some/relative/path", "is not an absolute path"],
        ["missing", join(dir, "nope"), "does not exist"],
        ["a file", join(dir, "file"), "is not a directory"],
        ["below a file", join(dir, "file", "below"), "is not a directory"],
        ...(root8
          ? []
          : ([["unreadable", join(dir, "locked"), "is not readable (EACCES)"]] as Array<
              [string, string, string]
            >)),
      ];
    };

    test.each([
      ["--data-root", "--data-root"],
      ["NEMAR_ZARR_DATA_ROOT", "NEMAR_ZARR_DATA_ROOT"],
      ["config", "config `zarrDataRoot`"],
    ])("from %s", (source, named) => {
      const cases = wrong();
      for (const [label, value, problem] of cases) {
        const run =
          source === "--data-root"
            ? serve(["--data-root", value], {})
            : source === "config"
              ? serve([], {}, value)
              : serve([], { NEMAR_ZARR_DATA_ROOT: value });
        expect(run.status, label).toBe(1);
        expect(run.stdout, label).toBe("");
        expect(run.stderr, label).toContain(
          `The data root "${value}" from ${named} ${problem}. Correct it, or unset it to read remotely.`,
        );
      }
      for (const [label, value] of cases) if (label === "unreadable") chmodSync(value, 0o755);
    });

    test("a wrong flag is not covered by a good variable or saved root", () => {
      const run = serve(["--data-root", "/no/such/root"], { NEMAR_ZARR_DATA_ROOT: full }, full);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("from --data-root does not exist");
    });
  });

  test.each([
    ["env", "NEMAR_ZARR_DATA_ROOT"],
    ["config", "config"],
  ])("a root from %s is used and named", async (source, named) => {
    const configDir = temp("mcp-copy-saved-");
    if (source === "config") {
      writeFileSync(join(configDir, "config.json"), JSON.stringify({ zarrDataRoot: full }));
    }
    const over =
      source === "env" ? { NEMAR_ZARR_DATA_ROOT: full } : { NEMAR_CONFIG_DIR: configDir };
    await session({ env: over }, async (mcp) => {
      const recipe = await mcp.call("read_window", recipeArgs(S1));
      expect(lastText(recipe)).toContain(`data root ${full} (from ${named}).`);
      expect(recipe.structuredContent?.envelope?.source).toMatchObject({
        data_root_source: source,
      });
    });
  });
});
