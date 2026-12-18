/**
 * Runs `runZarrDownload` in its own process, for the kill and lock tests (there is no command
 * yet): `bun zarr-download-runner.ts '<json options>'`. Prints the report as one JSON line and
 * exits 0; exits 1 with `{ error, kind }` for a run that could not start.
 */

import { runZarrDownload } from "../../src/lib/zarr-download/run";

const options = JSON.parse(process.argv[2] as string);
try {
  const report = await runZarrDownload(options);
  console.log(JSON.stringify(report));
  process.exit(0);
} catch (err) {
  console.log(
    JSON.stringify({
      error: err instanceof Error ? err.message : String(err),
      kind: (err as { kind?: string }).kind,
      name: (err as Error).name,
    }),
  );
  process.exit(1);
}
