/**
 * Takes a dataset's Zarr download lock in its own process, for the lock tests.
 *
 *   bun zarr-lock-runner.ts <hold|try> <root> <dataset> [holdMs]
 *
 * Prints one JSON line: `{ ok: true, pid }` once it holds the lock, or `{ ok: false, kind,
 * message }` and exits 1 when it is refused. `hold` keeps the lock until a line arrives on
 * stdin; `try` keeps it `holdMs` milliseconds. Either releases it and exits 0.
 */

import { ZarrLockError, acquireDownloadLock } from "../../src/lib/zarr-download/lock";

const [mode, root, datasetId, holdMs] = process.argv.slice(2) as [string, string, string, string?];

try {
  const lock = await acquireDownloadLock({
    root,
    datasetId,
    command: `nemar zarr download ${datasetId} (${mode})`,
  });
  console.log(JSON.stringify({ ok: true, pid: process.pid }));
  if (mode === "hold") {
    await new Promise<void>((resolve) => process.stdin.once("data", () => resolve()));
  } else {
    await Bun.sleep(Number(holdMs ?? 500));
  }
  lock.release();
  process.exit(0);
} catch (err) {
  if (err instanceof ZarrLockError) {
    console.log(JSON.stringify({ ok: false, kind: err.kind, message: err.message }));
    process.exit(1);
  }
  throw err;
}
