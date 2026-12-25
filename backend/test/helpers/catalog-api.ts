/**
 * The real public catalog route (`registerCatalogRoutes`, `GET /datasets/:id` and the list), over a
 * real bun:sqlite-backed D1 with every migration applied, served by `Bun.serve()` -- the API the CLI's
 * `nemar mcp serve` talks to in `test/mcp-serve.test.ts`. No mocks: the SQL runs as in production.
 * Hono is imported here so a root-level test does not need to resolve it.
 */

import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { registerCatalogRoutes } from "../../src/routes/datasets/catalog.js";
import { createMcpRoutes } from "../../src/routes/mcp.js";
import { createZarrDataRoutes } from "../../src/routes/zarr-data.js";
import type { Bindings, Variables } from "../../src/types/bindings.js";
import { InMemoryCache } from "./cache.js";
import { realD1 } from "./d1.js";

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

export interface CatalogApi {
  /** `http://127.0.0.1:<port>` -- the API base, no trailing slash. */
  url: string;
  stop(): void;
}

/** Serve `GET /datasets/:id` and friends from `db`. */
export function serveCatalogApi(db: Database): CatalogApi {
  const sub = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  registerCatalogRoutes(sub);
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", sub);
  const env = { DB: realD1(db), ENVIRONMENT: "development" } as unknown as Bindings;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => app.fetch(req, env, ctx),
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

interface WorkerTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
}

/** The hosted Worker's own `tools/list`, through its real MCP route. */
export async function workerToolsList(db: Database, zarrBase: string): Promise<WorkerTool[]> {
  const cache = new InMemoryCache();
  const app = createMcpRoutes({
    onerror: (err) => console.error("[mcp-serve test] worker transport error", err),
    cache: () => cache,
    fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
    zarrRoutes: createZarrDataRoutes({
      cache: () => cache,
      fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
      s3Base: zarrBase,
    }),
    rawGithubBase: zarrBase,
  });
  const env = { DB: realD1(db), ENVIRONMENT: "development" } as unknown as Bindings;
  const res = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Method": "tools/list",
        // The SDK requires this header for 2026-07-28 over HTTP.
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
    env,
    ctx,
  );
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const body = JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text) as {
    result: { tools: WorkerTool[] };
  };
  return body.result.tools;
}
