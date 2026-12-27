/**
 * The catalog URL of `nemar mcp serve` (ADR 0198 decision 2): a URL the public fetcher's host rule
 * refuses stops the server at startup with a configuration message, and the catalog source follows
 * a redirect that the rule allows and refuses one it does not.
 *
 * NO MOCKS. Real subprocesses and a real local HTTP server. Every URL a subprocess is given stays
 * on this machine (`spawn-config-loopback.unit.test.ts`): `localhost` and `127.0.0.2` are loopback
 * names the host rule still refuses.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { publicCatalogSource } from "../src/lib/mcp/catalog-source";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const ID = "nm000104";

describe("nemar mcp serve: a catalog URL the host rule refuses", () => {
  let home = "";
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "mcp-catalog-"));
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** Run the real command with stdin closed: a server that starts anyway exits 0. */
  async function serve(env: Record<string, string>, args: string[] = []) {
    const child = Bun.spawn([process.execPath, ENTRY, "mcp", "serve", ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        NEMAR_CONFIG_DIR: home,
        NEMAR_ZARR_DISK_CACHE_DIR: join(home, "cache"),
        NO_COLOR: "1",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, stdout, stderr };
  }

  test.each([
    ["plain http to an address the rule does not list", "http://127.0.0.2:9/api"],
    ["plain http to the name localhost", "http://localhost:9/api"],
  ])(
    "%s stops the server with a message naming the setting, not the URL",
    async (_name, url) => {
      // With the data plane set on its own, only the catalog URL is at fault; without it the
      // data plane is derived from the catalog URL, and the message must still be the catalog's.
      for (const extra of [{ NEMAR_ZARR_DATA_PLANE: "http://127.0.0.1:9/data" }, {}]) {
        const run = await serve({ TEST_API_URL: url, ...extra });
        expect(run.code, run.stderr).toBe(1);
        expect(run.stderr).toContain("[nemar mcp] The NEMAR catalog URL cannot be used");
        expect(run.stderr).not.toContain(url);
        expect(run.stderr).toContain("or http to 127.0.0.1 or [::1], is allowed");
        expect(run.stderr).toContain("TEST_API_URL");
        expect(run.stdout).toBe("");
      }
    },
    60_000,
  );

  test("credentials in the URL are refused and never printed", async () => {
    const run = await serve({
      TEST_API_URL: "http://someone:hunter2@127.0.0.1:9/api",
      NEMAR_ZARR_DATA_PLANE: "http://127.0.0.1:9/data",
    });
    expect(run.code, run.stderr).toBe(1);
    expect(run.stderr).toContain("carries a user name or password");
    expect(run.stderr).not.toContain("hunter2");
    expect(run.stderr).not.toContain("someone");
  }, 60_000);

  test("a startup refusal is its own answer: no hint to attach the log", async () => {
    const refusals = [
      {
        run: await serve({ TEST_API_URL: "http://localhost:9/api" }),
        message: "[nemar mcp] The NEMAR catalog URL cannot be used",
      },
      {
        run: await serve({ TEST_API_URL: "http://127.0.0.1:9" }, [
          "--data-root",
          join(home, "no-such-root"),
        ]),
        message: "no-such-root",
      },
    ];
    for (const { run, message } of refusals) {
      expect(run.code, run.stderr).toBe(1);
      expect(run.stderr).toContain(message);
      expect(run.stderr).not.toContain("attach the log");
    }
  }, 60_000);

  test.each(["NEMAR_ZARR_BASE", "NEMAR_ZARR_DATA_PLANE"])(
    "a refused %s stops the server with its message and no hint",
    async (name) => {
      const run = await serve({ TEST_API_URL: "http://127.0.0.1:9", [name]: "http://localhost:9" });
      expect(run.code, run.stderr).toBe(1);
      expect(run.stderr).toContain(
        `[nemar mcp] ${name}: only https, or http to 127.0.0.1 or [::1], is allowed\n`,
      );
      expect(run.stderr).not.toContain("localhost");
      expect(run.stderr).not.toContain("attach the log");
      expect(run.stdout).toBe("");
    },
    60_000,
  );

  test.each([
    ["does not parse", "//user:secret@[bad"],
    ["has no http scheme", "user:secret@127.0.0.1:9/api"],
  ])(
    "a catalog URL that %s is never echoed",
    async (_name, url) => {
      const run = await serve({
        TEST_API_URL: url,
        NEMAR_ZARR_DATA_PLANE: "http://127.0.0.1:9/data",
      });
      expect(run.code, run.stderr).toBe(1);
      expect(run.stderr).toBe(
        "[nemar mcp] Invalid catalog URL. Please provide a valid HTTPS URL or a permitted HTTP loopback URL\n",
      );
      expect(run.stdout).toBe("");
    },
    60_000,
  );

  test("a password with an unescaped slash, read as the path, is not printed", async () => {
    // Parses with host `localhost` and port 123; the rest of the "password" is the path. The
    // name `localhost` stands for the user name: the spawn guard wants a loopback host, and
    // the host rule refuses that one.
    const run = await serve({
      TEST_API_URL: "http://localhost:123/45@host/api",
      NEMAR_ZARR_DATA_PLANE: "http://127.0.0.1:9/data",
    });
    expect(run.code, run.stderr).toBe(1);
    // The whole output: a substring check could be met by the temporary config path.
    expect(run.stderr).toBe(
      `[nemar mcp] The NEMAR catalog URL cannot be used: only https, or http to 127.0.0.1 or [::1], is allowed. Correct TEST_API_URL if it is set, or the API URL saved in ${join(home, "config.json")}.\n`,
    );
    expect(run.stdout).toBe("");
  }, 60_000);

  test("an engine setting that does not parse is refused without its value", async () => {
    const run = await serve({
      TEST_API_URL: "http://127.0.0.1:9",
      NEMAR_ZARR_BASE: "http://user:secret@[bad",
    });
    expect(run.code, run.stderr).toBe(1);
    expect(run.stderr).toBe("[nemar mcp] NEMAR_ZARR_BASE: the value is not a valid URL\n");
    expect(run.stdout).toBe("");
  }, 60_000);

  test("loopback http starts the server", async () => {
    const run = await serve({ TEST_API_URL: "http://127.0.0.1:9" });
    expect(run.code, run.stderr).toBe(0);
  }, 60_000);
});

describe("nemar mcp serve: a custom catalog URL in a tool's error", () => {
  test("an unreachable catalog is reported without its URL", async () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-catalog-"));
    // Loopback with nothing listening; the path is what a mistyped password leaves there.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, "mcp", "serve"],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        NEMAR_CONFIG_DIR: home,
        NEMAR_ZARR_DISK_CACHE_DIR: join(home, "cache"),
        NEMAR_ZARR_BASE: "http://127.0.0.1:1",
        NO_COLOR: "1",
        TEST_API_URL: "https://127.0.0.1:1/45@host/api",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "catalog-test", version: "0" });
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: "list_recordings",
        arguments: { dataset_id: ID },
      });
      const text = JSON.stringify(result);
      expect(result.isError).toBe(true);
      expect(text).toContain("TEST_API_URL / the saved API URL");
      expect(text).not.toContain("45@host");
      expect(text).not.toContain("127.0.0.1:1/45");
    } finally {
      await client.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the catalog source: redirects", () => {
  const seen: string[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  const row = { dataset_id: ID, status: "active", visibility: "public", zarr_status: "ready" };

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        seen.push(pathname);
        const redirect = (location: string) =>
          new Response(null, { status: 302, headers: { Location: location } });
        if (pathname === `/v1/datasets/${ID}`) return redirect(`../moved/${ID}`);
        if (pathname === `/v1/moved/${ID}`) return Response.json({ dataset: row });
        if (pathname === `/away/datasets/${ID}`) {
          return redirect(`http://catalog.nemar.test/datasets/${ID}`);
        }
        return new Response("not found", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => {
    server.stop(true);
  });

  test("a 302 with a relative Location is followed to the row", async () => {
    seen.length = 0;
    const found = await publicCatalogSource({ apiUrl: `${base}/v1` }).loadPublicDatasetRow(ID);
    expect(found).toMatchObject({ dataset_id: ID, zarr_status: "ready" });
    expect(seen).toEqual([`/v1/datasets/${ID}`, `/v1/moved/${ID}`]);
  });

  /** A transport that records what it was asked to send. */
  const recording = () => {
    const sent: string[] = [];
    const transport = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(String(input));
        return fetch(input, init);
      },
      { preconnect: fetch.preconnect },
    ) as typeof fetch;
    return { sent, transport };
  };

  test("a redirect to plain http on another host is refused and not requested", async () => {
    const { sent, transport } = recording();
    const source = publicCatalogSource({ apiUrl: `${base}/away`, fetch: transport });
    await expect(source.loadPublicDatasetRow(ID)).rejects.toThrow(
      /could not be read for nm000104 \(refused: only https, or http to 127\.0\.0\.1 or \[::1\], is allowed\)/,
    );
    expect(sent).toEqual([`${base}/away/datasets/${ID}`]);
  });

  test("a plain-http catalog on another host sends nothing", async () => {
    const { sent, transport } = recording();
    const source = publicCatalogSource({
      apiUrl: "http://catalog.nemar.test",
      fetch: transport,
    });
    await expect(source.loadPublicDatasetRow(ID)).rejects.toThrow(
      /or http to 127\.0\.0\.1 or \[::1\], is allowed/,
    );
    expect(sent).toEqual([]);
  });
});
