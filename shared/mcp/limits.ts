/**
 * Input limits both MCP servers (the Worker's and the CLI's `nemar mcp serve`) pass to the
 * SDK, so one value governs both (ADR 0196 decision 1).
 */

import { RECIPE_SANITY_MAX_CHANNELS } from "../contract/mcp.js";

/**
 * The SDK counts array elements and object keys of a tool call's arguments
 * (GHSA-46jr-4wx8-v453). The largest legitimate input is `read_window`'s 4,096 channel indices
 * plus its keys. Stdio has no request body, so `maxRequestBodySize` stays the Worker's alone.
 */
export const MCP_MAX_TOOL_INPUT_ELEMENTS = RECIPE_SANITY_MAX_CHANNELS + 64;
