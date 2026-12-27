/**
 * Crash safety of the Zarr downloader (ADR 0198 decision 5):
 * whatever kills the downloader, a final path never holds a partial or unverified file, the
 * flags never claim more than is on disk, and the next run finishes the job. Real subprocesses killed with SIGKILL at points of a paced
 * transfer; a reader in a third process while a download runs; a disk that fills (a file-size
 * limit on the process, which makes a write fail as a full disk does).
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeRecordsPath } from "../shared/contract/zarr-download";
import {
  ID,
  createHarness,
  dataFiles,
  onlyVersionDir,
  ready,
} from "./helpers/zarr-download-harness";

const h = createHarness();
const RUNNER = join(import.meta.dir, "helpers/zarr-download-runner.ts");
const PROBE = join(import.meta.dir, "helpers/zarr-reader-probe.ts");

const served = (): Map<string, Uint8Array> => {
  const prefix = `${ID}/zarr/`;
  const out = new Map<string, Uint8Array>();
  for (const [k, v] of h.stand.files) if (k.startsWith(prefix)) out.set(k.slice(prefix.length), v);
  return out;
};
const totalBytes = (): number => [...served().values()].reduce((a, v) => a + v.length, 0);

/** Options as JSON for the runner: what `h.options()` holds minus what cannot be serialised. */
const runnerArgs = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...h.options(), ...over });

/** What a run that stopped anywhere must leave: every file at a final path is an object of the
 *  dataset, whole and read-only; every flag is true to what is on disk. */
function expectConsistent(dir: string): void {
  const objects = served();
  for (const file of dataFiles(dir)) {
    const want = objects.get(file);
    expect(want, `${file} is an object of the dataset`).toBeDefined();
    expect(readFileSync(join(dir, file)).equals(Buffer.from(want as Uint8Array)), file).toBe(true);
    expect(statSync(join(dir, file)).mode & 0o222, `${file} is read-only`).toBe(0);
  }
  if (!existsSync(join(dir, ".nemar/manifest.json"))) return;
  const present = new Set(dataFiles(dir));
  for (const s of h.manifestOf(dir).stores) {
    const own = [...objects.keys()].filter((k) => k.startsWith(`${s.zarr}/`));
    const level0 = own.filter(
      (k) => k.includes("/0/c/") || /\/0\/zarr\.json$/.test(k) || k.includes("/events/"),
    );
    const levelZeroNeeds = [
      `${s.zarr}/zarr.json`,
      ...own.filter((k) => /\/zarr\.json$/.test(k) && !k.includes("/view")),
      ...level0,
    ];
    if (s.level0_complete)
      for (const k of levelZeroNeeds) expect(present.has(k), `${k} (level0_complete)`).toBe(true);
    if (s.state === "complete")
      for (const k of own) expect(present.has(k), `${k} (complete)`).toBe(true);
    if (s.state === "complete") expect(s.level0_complete).not.toBe(false);
  }
}

async function runUntilKilled(atBytes: number) {
  h.stand.bytesSent = 0;
  const proc = Bun.spawn(["bun", RUNNER, runnerArgs({ jobs: 4 })], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const finished = proc.exited.then(() => true);
  while (h.stand.bytesSent < atBytes) {
    if (await Promise.race([finished, Bun.sleep(1).then(() => false)])) break;
  }
  proc.kill("SIGKILL");
  const code = await proc.exited;
  return { code, signal: proc.signalCode, bytes: h.stand.bytesSent };
}

describe.skipIf(!ready)("SIGKILL during a transfer", () => {
  test("after every kill the folder is consistent, and the final resume ends byte-identical", async () => {
    h.stand.pace = { chunkBytes: 2048, delayMs: 4 };
    const total = totalBytes();
    const fractions = [0.08, 0.3, 0.2, 0.35, 0.5];
    let killed = 0;
    for (const f of fractions) {
      const r = await runUntilKilled(Math.floor(total * f));
      if (r.signal === "SIGKILL") killed++;
      const dirs = existsSync(join(h.root, ID, "zarr")) ? onlyVersionDir(h.root) : null;
      if (dirs) expectConsistent(dirs);
    }
    expect(killed).toBeGreaterThanOrEqual(3);

    // the lock a killed run left belongs to a dead process on this machine: recovered by itself
    h.stand.pace = { chunkBytes: 64 * 1024, delayMs: 0 };
    const report = await h.run();
    expect(report.outcome).toBe("complete");
    const dir = report.versionDir;
    expectConsistent(dir);
    expect(new Set(dataFiles(dir))).toEqual(new Set(served().keys()));
    expect(h.tmpLeft(dir)).toEqual([]);
    for (const s of h.manifestOf(dir).stores) {
      expect(s.state).toBe("complete");
      expect(s.level0_complete).toBe(true);
    }
  }, 120_000);

  test("a file cut short on disk (power loss, a bad copy) is caught on resume and repaired", async () => {
    const first = await h.run();
    const victim = `${h.level0Chunk(first.stores[0]?.zarr as string)}`;
    const zarr = first.stores[0]?.zarr as string;
    const path = join(first.versionDir, zarr, victim);
    chmodSync(path, 0o644);
    truncateSync(path, statSync(path).size - 1);
    const again = await h.run();
    expect(again.outcome).toBe("complete");
    expect(again.filesFetched).toBe(1);
    h.expectIdenticalToServer(again.versionDir);
    expectConsistent(again.versionDir);
  });
});

describe.skipIf(!ready)("a reader while a download runs", () => {
  test("a process that lists and reads the folder throughout never sees a partial or writable file", async () => {
    h.stand.pace = { chunkBytes: 4096, delayMs: 2 };
    const expected: Record<string, string> = {};
    for (const [k, v] of served()) expected[k] = h.md5(v);
    const aux = join(tmpdir(), `zarr-reader-${process.pid}-${Date.now()}`);
    const expectedFile = `${aux}.json`;
    const stopFile = `${aux}.stop`;
    writeFileSync(expectedFile, JSON.stringify(expected));
    // the version folder is named by the index, so wait for it to exist
    const versionDirPromise = (async () => {
      for (;;) {
        if (existsSync(join(h.root, ID, "zarr"))) {
          const dirs = (await import("node:fs")).readdirSync(join(h.root, ID, "zarr"));
          if (dirs[0]) return join(h.root, ID, "zarr", dirs[0]);
        }
        await Bun.sleep(1);
      }
    })();
    const run = h.run({ jobs: 4 });
    const dir = await versionDirPromise;
    const probe = Bun.spawn(["bun", PROBE, dir, expectedFile, stopFile], { stdout: "pipe" });
    const report = await run;
    writeFileSync(stopFile, "");
    const out = JSON.parse(await new Response(probe.stdout).text()) as {
      checked: number;
      seen: number;
      verified: number;
      violations: string[];
    };
    await probe.exited;
    expect(report.outcome).toBe("complete");
    expect(out.violations).toEqual([]);
    expect(out.checked).toBeGreaterThan(out.seen); // the same files were read more than once
    expect(out.verified).toBe(served().size);
  }, 60_000);
});

/** Block SIGXFSZ (a signal mask survives `exec`, and Bun's runtime replaces any disposition set
 *  before it, which would kill the process), limit the size of a file the process may write to
 *  10 KB, then run the command: a write past the limit fails with EFBIG instead. */
const BLOCK_XFSZ_AND_EXEC = `
import os, resource, signal, sys
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGXFSZ})
resource.setrlimit(resource.RLIMIT_FSIZE, (10240, 10240))
os.execvp(sys.argv[1], sys.argv[1:])
`;

describe.skipIf(!ready)("disk full", () => {
  test("a write that fails for lack of space stops the run cleanly: outcome failed, no partial file, no temp file", async () => {
    // Every chunk of this dataset is larger than the 10 KB limit, so its write fails with EFBIG,
    // which the downloader treats as a full disk.
    const proc = Bun.spawn(
      ["python3", "-I", "-c", BLOCK_XFSZ_AND_EXEC, "bun", RUNNER, runnerArgs({ jobs: 2 })],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [text, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    expect(text.trim(), `exit ${code}: ${err.slice(0, 500)}`).not.toBe("");
    const report = JSON.parse(text.trim().split("\n").pop() as string);
    expect(report.outcome).toBe("failed");
    expect(report.outOfSpace).toBe(true);
    const dir = report.versionDir as string;
    expectConsistent(dir);
    expect(h.tmpLeft(dir)).toEqual([]);
    const flags = h.manifestOf(dir).stores;
    expect(flags.every((s) => s.state !== "complete" && s.level0_complete !== true)).toBe(true);

    // with space again, the same folder is finished
    const again = await h.run();
    expect(again.outcome).toBe("complete");
    h.expectIdenticalToServer(again.versionDir);
  }, 60_000);
});

/** Every file below `dir` with its size and mtime: what a write would change. */
function snapshot(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const path = join(e.parentPath, e.name);
      const st = statSync(path);
      return `${path.slice(dir.length)} ${st.size} ${st.mtimeMs}`;
    })
    .sort()
    .join("\n");
}

describe.skipIf(!ready)("an error in one worker", () => {
  test("the other workers stop and settle before the lock is released: nothing is written after the run rejects", async () => {
    const first = await h.run();
    const dir = first.versionDir;
    const [a, b, c] = first.stores.map((s) => s.zarr) as [string, string, string];
    // The error is a real one that does not depend on permissions: a worker finds that its
    // store's chunk is gone from the server while the index has changed (it is marked
    // inconsistent, which writes the manifest), and the manifest cannot be written because a
    // directory stands where manifest.json must be replaced.
    const gone = h.chunkKeys(a).filter((k) => k.startsWith("eeg_250hz/0/c/"))[1] as string;
    const goneKey = `${ID}/zarr/${a}/${gone}`;
    const goneBytes = h.stand.files.get(goneKey) as Uint8Array;
    const indexKey = `${ID}/zarr/index.json`;
    const indexBytes = h.stand.files.get(indexKey) as Uint8Array;
    chmodSync(join(dir, a, gone), 0o644);
    rmSync(join(dir, a, gone));
    h.stand.remove(goneKey);
    // other objects to fetch, slowly, in the other workers
    for (const zarr of [b, c]) {
      for (const key of h.chunkKeys(zarr).slice(0, 4)) {
        chmodSync(join(dir, zarr, key), 0o644);
        rmSync(join(dir, zarr, key));
      }
    }
    h.stand.pace = { chunkBytes: 2048, delayMs: 20 };
    h.stand.requestLog.length = 0;
    // The 403 is retried after a long backoff: there is time to change the world meanwhile.
    const outcome = h.run({ jobs: 4, retry: { backoffMs: 400 } }).then(
      () => null,
      (err: unknown) => err,
    );
    for (let i = 0; i < 500 && h.stand.requests(goneKey, "GET").length === 0; i++)
      await Bun.sleep(10);
    expect(h.stand.requests(goneKey, "GET").length).toBeGreaterThan(0);
    const index = JSON.parse(new TextDecoder().decode(indexBytes));
    h.stand.put(
      indexKey,
      new TextEncoder().encode(JSON.stringify({ ...index, updated_utc: "2026-12-11T11:00:00Z" })),
      { lastModified: Date.parse("2026-12-11T12:00:00Z") },
    );
    const manifestPath = join(dir, ".nemar/manifest.json");
    rmSync(manifestPath);
    mkdirSync(join(manifestPath, "in-the-way"), { recursive: true });

    expect(await outcome).toBeInstanceOf(Error);
    // The lock is gone, and nothing is still writing.
    expect(existsSync(join(h.root, ID, ".nemar", "download.lock"))).toBe(false);
    const atRejection = snapshot(dir);
    await Bun.sleep(400);
    expect(snapshot(dir)).toBe(atRejection);
    expect(h.tmpLeft(dir)).toEqual([]);
    // No file at a final path is partial: whatever is there is byte-identical to the server's.
    h.stand.put(indexKey, indexBytes, { lastModified: Date.parse("2026-12-10T12:00:01Z") });
    h.stand.put(goneKey, goneBytes, { lastModified: Date.parse("2026-12-10T12:00:00Z") });
    h.expectIdenticalToServer(dir);
    // And once the way is cleared, the next run finishes the job.
    rmSync(manifestPath, { recursive: true });
    h.stand.pace = { chunkBytes: 64 * 1024, delayMs: 0 };
    const again = await h.run();
    expect(again.outcome).toBe("complete");
    h.expectIdenticalToServer(again.versionDir);
  }, 60_000);
});
