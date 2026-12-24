/**
 * `nemar mcp serve`: the MCP recording tools (`list_recordings`, `read_window`, `get_events`,
 * `render_overview`) over stdio, for an agent on this machine (ADR 0196). Reads public data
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

Add it to Claude Code:
  $ claude mcp add nemar -- nemar mcp serve

For a client that takes JSON config:
  {"mcpServers": {"nemar": {"command": "nemar", "args": ["mcp", "serve"]}}}`,
  )
  .action(async (options: { dataRoot?: string }) => {
    const { serveLocalMcp } = await import("../lib/mcp/server.js");
    process.exit(await serveLocalMcp({ dataRoot: options.dataRoot }));
  });
