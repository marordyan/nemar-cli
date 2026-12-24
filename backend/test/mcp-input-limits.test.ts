// CI TIER: unit-pure

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RECIPE_SANITY_MAX_CHANNELS } from "../../shared/contract/mcp";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "../src/mcp/server";
import { MCP_MAX_REQUEST_BODY_BYTES, createMcpRoutes } from "../src/routes/mcp";
import { ABSENT_DATASET_ID } from "../src/services/datasetId";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const PROTOCOL_VERSION = "2026-07-28";
const RECORDING_ARGS = { dataset_id: ABSENT_DATASET_ID, recording: "recording.zarr" };
const CATALOG_MISS = `Dataset "${ABSENT_DATASET_ID}" was not found in the public catalog`;
const ELEMENT_LIMIT = `arguments contain more than the maximum of ${MCP_MAX_TOOL_INPUT_ELEMENTS} elements`;

interface ToolResponse {
  error?: { message: string };
  result?: { isError?: boolean; content: Array<{ type: string; text?: string }> };
}

function toolCall(name: string, args: Record<string, unknown>): { body: string; headers: Headers } {
  return {
    headers: new Headers({
      "Content-Type": "application/json",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      "MCP-Protocol-Version": PROTOCOL_VERSION,
    }),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}

describe("MCP request limits", () => {
  const app = createMcpRoutes();
  let db: Database;
  beforeAll(() => {
    db = freshDb();
  });
  afterAll(() => db.close());

  async function post(call: ReturnType<typeof toolCall>): Promise<Response> {
    // As in mcp-route.test.ts, provide the runtime context and use the rate limiter's
    // development bypass. The catalog is empty, so the tools never fetch a recording.
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        p.catch(() => {});
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const env = { DB: realD1(db), ENVIRONMENT: "development" } as Bindings;
    return app.request("/mcp", { method: "POST", ...call }, env, ctx);
  }

  test("read_window accepts the maximum number of channel indices", async () => {
    const response = await post(
      toolCall("read_window", {
        ...RECORDING_ARGS,
        group: "eeg",
        start_s: 1,
        duration_s: 10,
        channels: Array.from({ length: RECIPE_SANITY_MAX_CHANNELS }, (_, index) => index),
        taste: false,
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ToolResponse;
    expect(body.result?.content[0]?.text).toContain(CATALOG_MISS);
  });

  test("get_events rejects arguments over the element limit", async () => {
    const response = await post(
      toolCall("get_events", {
        ...RECORDING_ARGS,
        // The input schema passes through unknown fields, so this reaches the SDK's limit.
        extra: Array.from({ length: MCP_MAX_TOOL_INPUT_ELEMENTS + 1 }, (_, index) => index),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ToolResponse;
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toContain(ELEMENT_LIMIT);
  });

  test("the SDK returns 413 for a body one byte over the limit, with CORS headers", async () => {
    const call = toolCall("get_events", RECORDING_ARGS);
    // Padding this ASCII JSON with spaces changes only the byte count.
    call.body = call.body.padEnd(MCP_MAX_REQUEST_BODY_BYTES + 1);
    call.headers.set("Origin", "https://osc.earth");
    const response = await post(call);
    expect(response.status).toBe(413);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://osc.earth");
  });

  // The SDK requires this header for 2026-07-28. OSA's Python SDK client sends it.
  // A client that omits it will be refused starting with this release.
  test("2026-07-28 tools/call requires the MCP-Protocol-Version header", async () => {
    const call = toolCall("get_events", RECORDING_ARGS);
    call.headers.delete("MCP-Protocol-Version");
    const refused = await post(call);
    expect(refused.status).toBe(400);
    const refusal = (await refused.json()) as ToolResponse;
    expect(refusal.error?.message).toContain("the required MCP-Protocol-Version header is absent");
    expect(refusal.result).toBeUndefined();

    call.headers.set("MCP-Protocol-Version", PROTOCOL_VERSION);
    const answered = await post(call);
    expect(answered.status).toBe(200);
    const body = (await answered.json()) as ToolResponse;
    expect(body.result?.content[0]?.text).toContain(CATALOG_MISS);
  });
});
