/**
 * The JSON array in `wrangler d1 execute --json` output, or null when there is none: the part between a line
 * that is just `[` and the last line that is just `]`. wrangler prints a `[WARNING]` banner (with ANSI color
 * codes) around the array when, for example, a proxy variable is set; slicing from the first `[` or to the
 * end of the text hands that banner to JSON.parse.
 */
export function parseWranglerJson(output: string): { results: unknown[] }[] | null {
  const jsonStart = output.search(/^\[\s*$/m);
  const jsonEnd = output.search(/^\]\s*$(?![\s\S]*^\]\s*$)/m);
  if (jsonStart < 0 || jsonEnd < jsonStart) return null;
  return JSON.parse(output.slice(jsonStart, jsonEnd + 1)) as { results: unknown[] }[];
}
