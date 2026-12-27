/**
 * `nemar mcp serve`: the MCP recording tools (`list_recordings`, `read_window`, `get_events`,
 * `render_overview`) over stdio, for an agent on this machine (ADR 0198). Reads public data
 * through the CLI's fetch stack and disk cache; sends no credentials.
 */

import { Command } from "commander";

export const mcpCommand = new Command("mcp").description("Run NEMAR's MCP server locally");

mcpCommand
  .command("serve")
  .description("Serve the recording tools to an MCP client over stdio")
  .option("--data-root <dir>", "Read downloaded Zarr copies from this folder first")
  .addHelpText(
    "after",
    `
stdout carries only the MCP protocol; logs go to stderr.

Downloaded copies (see \`nemar zarr download\`) are read from the data root: --data-root,
then NEMAR_ZARR_DATA_ROOT, then the saved root. With none set, everything is read remotely.
A data root that is set but wrong (not absolute, missing, not a folder, not readable) stops the
server at startup; it never reads remotely instead. So does a NEMAR_ZARR_BASE or
NEMAR_ZARR_DATA_PLANE that cannot be used. A copy downloaded with -o outside the data
root is not read. After repairing a version in place, restart the server to be sure it reads
the repaired files.

Add it to Claude Code:
  $ claude mcp add nemar -- nemar mcp serve

For a client that takes JSON config:
  {"mcpServers": {"nemar": {"command": "nemar", "args": ["mcp", "serve"]}}}`,
  )
  .action(async (options: { dataRoot?: string }) => {
    const { serveLocalMcp } = await import("../lib/mcp/server.js");
    process.exit(await serveLocalMcp({ dataRoot: options.dataRoot }));
  });
