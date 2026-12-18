/**
 * Whether `argv` (the command line without the program) runs `nemar mcp serve`. The entry point
 * asks it before Commander parses anything: the server's stdout is the JSON-RPC stream, so that
 * run gets no update check, no notices request, no dev-build banner and no colour.
 */
export function isMcpServeInvocation(argv: readonly string[]): boolean {
  const words = argv.filter((arg) => !arg.startsWith("-"));
  return words[0] === "mcp" && words[1] === "serve";
}
