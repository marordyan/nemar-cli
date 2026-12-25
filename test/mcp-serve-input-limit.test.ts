/**
 * The input size limit of `nemar mcp serve` (ADR 0196 decision 1, phase 5.1): the local server passes
 * the SDK the same `maxToolInputElements` as the hosted Worker, from one constant
 * (`shared/mcp/limits.ts`), so a call the Worker refuses for its size is refused here too, and a
 * call at the largest legitimate size (`read_window` with 4,096 channel indices) is not.
 *
 * NO MOCKS. `nemar mcp serve` is a real subprocess (`src/index.ts`) driven over stdio by the
 * official SDK client. The catalog API is the real catalog route over a real bun:sqlite D1, behind a
 * counting forwarder, and the data host is the phase 1 fixture server, so "refused before any
 * fetch" is read off real request counts. The Worker's answer comes from its real MCP route over a
 * real D1, the same way `backend/test/mcp-input-limits.test.ts` drives it.
 *
 * CI TIER: integration. It spawns the CLI and serves on loopback ports (`TEST_API_URL`), as
 * `test/mcp-serve.test.ts` does.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createMcpRoutes } from "../backend/src/routes/mcp";
import { ABSENT_DATASET_ID } from "../backend/src/services/datasetId";
import type { Bindings } from "../backend/src/types/bindings";
import { serveCatalogApi } from "../backend/test/helpers/catalog-api";
import { freshDb, realD1 } from "../backend/test/helpers/d1";
import { type FixtureServer, startFixtureServer } from "../backend/test/helpers/fixture-server";
import { RECIPE_SANITY_MAX_CHANNELS } from "../shared/contract/mcp";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "../shared/mcp/limits";
import { assertLoopbackApi } from "./helpers/loopback-api";

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
const PROTOCOL_VERSION = "2026-07-28";
const RECORDING_ARGS = { dataset_id: ABSENT_DATASET_ID, recording: "recording.zarr" };
const CATALOG_MISS = `Dataset "${ABSENT_DATASET_ID}" was not found in the public catalog`;
const ELEMENT_LIMIT = `arguments contain more than the maximum of ${MCP_MAX_TOOL_INPUT_ELEMENTS} elements`;
const LIMIT_PLUS_ONE = MCP_MAX_TOOL_INPUT_ELEMENTS + 1;

let db: Database;
let fixture: FixtureServer;
let apiStop: () => void;
let forwarder: ReturnType<typeof Bun.serve>;
let apiRequests = 0;
let client: Client;
const tempDirs: string[] = [];

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

/** The text a refused or answered call carries: an error thrown by the client, or the result. */
async function callText(
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; threw: boolean; isError: boolean }> {
  try {
    const result = (await client.callTool({ name, arguments: args })) as ToolResult;
    return {
      text: result.content.map((c) => c.text ?? "").join("\n"),
      threw: false,
      isError: result.isError === true,
    };
  } catch (err) {
    return { text: (err as Error).message, threw: true, isError: true };
  }
}

beforeAll(async () => {
  db = freshDb();
  fixture = startFixtureServer();
  const api = serveCatalogApi(db);
  apiStop = api.stop;
  // Count every request the CLI makes to the catalog API, and pass it on unchanged.
  forwarder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      apiRequests++;
      const url = new URL(req.url);
      return fetch(`${api.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
      });
    },
  });
  const configDir = mkdtempSync(join(tmpdir(), "mcp-limit-config-"));
  const cacheDir = mkdtempSync(join(tmpdir(), "mcp-limit-cache-"));
  tempDirs.push(configDir, cacheDir);
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: configDir,
    TMPDIR: process.env.TMPDIR,
    NO_COLOR: "1",
    NEMAR_CONFIG_DIR: configDir,
    TEST_API_URL: `http://127.0.0.1:${forwarder.port}`,
    NEMAR_ZARR_BASE: fixture.url.replace("localhost", "127.0.0.1"),
    NEMAR_ZARR_DISK_CACHE_DIR: cacheDir,
  };
  assertLoopbackApi(env, "test/mcp-serve-input-limit.test.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY, "mcp", "serve"],
    cwd: ROOT,
    env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<
      string,
      string
    >,
    stderr: "pipe",
  });
  client = new Client({ name: "mcp-serve-input-limit-test", version: "0" });
  await client.connect(transport);
}, 30_000);

afterAll(async () => {
  await client?.close();
  forwarder?.stop(true);
  apiStop?.();
  fixture?.stop();
  db?.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("nemar mcp serve input size limit", () => {
  test("read_window with exactly 4,096 channel indices is accepted", async () => {
    const answered = await callText("read_window", {
      ...RECORDING_ARGS,
      group: "eeg",
      start_s: 1,
      duration_s: 10,
      channels: Array.from({ length: RECIPE_SANITY_MAX_CHANNELS }, (_, index) => index),
      taste: false,
    });
    expect(answered.threw).toBe(false);
    expect(answered.text).toContain(CATALOG_MISS);
    expect(answered.text).not.toContain("more than the maximum");
  });

  test("an array of limit + 1 entries is refused, naming the limit, before any fetch", async () => {
    const apiBefore = apiRequests;
    const dataBefore = fixture.requestLog.length;
    const refused = await callText("get_events", {
      ...RECORDING_ARGS,
      // The input schema passes unknown fields through, so this reaches the SDK's limit.
      extra: Array.from({ length: LIMIT_PLUS_ONE }, (_, index) => index),
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(ELEMENT_LIMIT);
    expect(apiRequests).toBe(apiBefore);
    expect(fixture.requestLog.length).toBe(dataBefore);
  });

  // SDK 2.3.1 counts every object key and array element of the arguments, nested ones too.
  // RECORDING_ARGS and `extra` are three keys, so an `extra` of n entries counts n + 3.
  const argsCounting = (elements: number) => ({
    ...RECORDING_ARGS,
    extra: Array.from({ length: elements - Object.keys(RECORDING_ARGS).length - 1 }, () => 0),
  });

  test("a call counting exactly the limit passes the size check", async () => {
    const answered = await callText("get_events", argsCounting(MCP_MAX_TOOL_INPUT_ELEMENTS));
    expect(answered.threw).toBe(false);
    expect(answered.text).toContain(CATALOG_MISS);
    expect(answered.text).not.toContain("more than the maximum");
  });

  test("a call counting limit + 1 is refused before any fetch", async () => {
    const apiBefore = apiRequests;
    const dataBefore = fixture.requestLog.length;
    const refused = await callText("get_events", argsCounting(MCP_MAX_TOOL_INPUT_ELEMENTS + 1));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(ELEMENT_LIMIT);
    expect(apiRequests).toBe(apiBefore);
    expect(fixture.requestLog.length).toBe(dataBefore);
  });

  test("the limit is the Worker's: both refuse the same call with the same words", async () => {
    const args = {
      ...RECORDING_ARGS,
      extra: Array.from({ length: LIMIT_PLUS_ONE }, (_, index) => index),
    };
    const local = await callText("get_events", args);

    const app = createMcpRoutes();
    const workerDb = freshDb();
    try {
      const ctx = {
        waitUntil: (p: Promise<unknown>) => {
          p.catch(() => {});
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
      const env = { DB: realD1(workerDb), ENVIRONMENT: "development" } as Bindings;
      const response = await app.request(
        "/mcp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Mcp-Method": "tools/call",
            "Mcp-Name": "get_events",
            "MCP-Protocol-Version": PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "get_events",
              arguments: args,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        },
        env,
        ctx,
      );
      const body = (await response.json()) as {
        result?: { isError?: boolean; content: Array<{ text?: string }> };
      };
      const workerText = body.result?.content[0]?.text ?? "";
      expect(body.result?.isError).toBe(true);
      expect(workerText).toContain(ELEMENT_LIMIT);
      // The sentence that names the limit is the same in both.
      const sentence = (text: string) => text.match(/more than the maximum of \d+ elements/)?.[0];
      expect(sentence(local.text)).toBe(sentence(workerText));
    } finally {
      workerDb.close();
    }
  });
});
