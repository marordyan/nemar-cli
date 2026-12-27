/**
 * The CLI, with one difference in its engine child: after a window was read from a downloaded
 * copy and before the engine checks the copy again, the manifest named by
 * NEMAR_ZARR_TEST_CHANGED_MANIFEST has its store flags cleared, as a repair running at that
 * moment would (test/zarr-read-copy.test.ts). Everything else is the real CLI and engine: the
 * parent starts its engine from this same entry.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { ZARR_ENGINE_COMMAND } from "../../src/lib/zarr-engine/command";
import { runEngine } from "../../src/lib/zarr-engine/run";

function clearFlags(): void {
  const path = process.env.NEMAR_ZARR_TEST_CHANGED_MANIFEST as string;
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  for (const store of manifest.stores) {
    Object.assign(store, { state: "in_progress", level0_complete: false });
  }
  writeFileSync(`${path}.new`, JSON.stringify(manifest));
  renameSync(`${path}.new`, path);
}

if (process.argv[2] === ZARR_ENGINE_COMMAND) {
  process.exit(
    await runEngine(process.env, process.stdin, process.stdout, { afterLocalRead: clearFlags }),
  );
} else {
  await import("../../src/index");
}
