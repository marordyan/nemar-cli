/**
 * `nemar mcp serve`: the MCP recording tools (`list_recordings`, `read_window`, `get_events`,
 * `render_overview`) over stdio, for an agent on this machine (ADR 0185). Reads public data
 * through the CLI's fetch stack and disk cache; sends no credentials.
 */

import { Command } from "commander";

export const mcpCommand = new Command("mcp").description("Run NEMAR's MCP server locally");

mcpCommand
  .command("serve")
  .description("Serve the recording tools to an MCP client over stdio")
  .addHelpText(
    "after",
    `
stdout carries only the MCP protocol; logs go to stderr.

Add it to Claude Code:
  $ claude mcp add nemar -- nemar mcp serve

For a client that takes JSON config:
  {"mcpServers": {"nemar": {"command": "nemar", "args": ["mcp", "serve"]}}}`,
  )
  .action(async () => {
    const { serveLocalMcp } = await import("../lib/mcp/server.js");
    process.exit(await serveLocalMcp());
  });
