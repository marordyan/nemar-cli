/**
 * Completion flags of a Zarr download (ADR 0198 decision 5):
 * the manifest is the signal a reader waits for, because a missing chunk or shard of a
 * Zarr v3 store reads as `fill_value` and not as an error. A flag never claims more than is on disk, and is cleared and written BEFORE a repair
 * starts. The stand-in holds responses so the manifest can be read while a repair is under way.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storeRecordsPath } from "../shared/contract/zarr-download";
import { Gate } from "./helpers/s3-standin";
import { objectsOf } from "./helpers/zarr-dataset-standin";
import { ID, STORES, createHarness, onlyVersionDir, ready } from "./helpers/zarr-download-harness";

const h = createHarness();
const RUNNER = join(import.meta.dir, "helpers/zarr-download-runner.ts");
const [A, B, C] = STORES.map((s) => s.zarr) as [string, string, string];

const flagsOf = (dir: string, zarr: string) => {
  const s = h.manifestOf(dir).stores.find((x) => x.zarr === zarr);
  return { state: s?.state, level0_complete: s?.level0_complete };
};

/** Replace a read-only file the way a test (not the downloader) may: make it writable first. */
function rewrite(path: string, text: string): void {
  chmodSync(path, 0o644);
  writeFileSync(path, text);
  chmodSync(path, 0o444);
}

/** Download everything, then damage one chunk of store A by cutting it short. */
async function damaged(kind: "level0" | "view"): Promise<{ dir: string; key: string }> {
  const first = await h.run();
  const key = kind === "level0" ? h.level0Chunk(A) : h.viewChunk(A);
  const path = join(first.versionDir, A, key);
  chmodSync(path, 0o644);
  truncateSync(path, 100);
  return { dir: first.versionDir, key };
}

describe.skipIf(!ready)("invalidation comes before repair", () => {
  test("a level-0 chunk of a complete store is damaged: both flags are cleared while the re-fetch is held, and set again after", async () => {
    const { dir, key } = await damaged("level0");
    expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${A}/${key}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
    const pending = h.run();
    await gate.reached;
    // The repair has not started: the damaged file is gone, and the manifest on disk already
    // says the store is neither complete nor level-0 complete.
    expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: false });
    expect(existsSync(join(dir, A, key))).toBe(false);
    // The other stores are untouched.
    expect(flagsOf(dir, B)).toEqual({ state: "complete", level0_complete: true });
    gate.release();
    const r = await pending;
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 1 });
    expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
    h.expectIdenticalToServer(dir);
  });

  test("a view chunk is damaged: only complete is cleared, level 0 stays marked", async () => {
    const { dir, key } = await damaged("view");
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${A}/${key}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
    const pending = h.run();
    await gate.reached;
    expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: true });
    gate.release();
    expect((await pending).outcome).toBe("complete");
    expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
  });

  test("a zarr.json on the path to level 0 that changed clears both flags before the rest of the store is planned", async () => {
    const first = await h.run();
    const dir = first.versionDir;
    // The level-0 array's metadata changes on the server (an attribute); a later document of the
    // same store is held while the manifest is read.
    const level0Doc = `${ID}/zarr/${A}/eeg_250hz/0/zarr.json`;
    const doc = JSON.parse(new TextDecoder().decode(h.stand.files.get(level0Doc)));
    doc.attributes = { ...doc.attributes, usable_for_inference: false };
    h.stand.put(level0Doc, new TextEncoder().encode(JSON.stringify(doc)), {
      lastModified: Date.parse("2026-12-10T12:00:00Z"),
    });
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${A}/eeg_250hz/view/1/zarr.json`, {
      kind: "hold",
      afterBytes: 0,
      gate,
      times: 1,
    });
    const pending = h.run({ jobs: 1 });
    await gate.reached;
    expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: false });
    gate.release();
    expect((await pending).outcome).toBe("complete");
    expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
    expect(readFileSync(join(dir, A, "eeg_250hz/0/zarr.json"), "utf8")).toBe(
      new TextDecoder().decode(h.stand.files.get(level0Doc)),
    );
  });

  test("SIGKILL during the repair leaves the flags cleared, and the next run repairs and sets them", async () => {
    const { dir, key } = await damaged("level0");
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${A}/${key}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
    const child = Bun.spawn(["bun", RUNNER, JSON.stringify(h.options())], {
      stdout: "pipe",
      stderr: "inherit",
    });
    await gate.reached;
    expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: false });
    child.kill("SIGKILL");
    await child.exited;
    // Still cleared on disk, and the file that was removed is not at its final path.
    expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: false });
    expect(existsSync(join(dir, A, key))).toBe(false);
    gate.release();
    const r = await h.run();
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 1 });
    expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
    h.expectIdenticalToServer(dir);
  });

  test("a reader that checks the flag before and after a store detects a repair in between", async () => {
    const { dir, key } = await damaged("level0");
    // The reader's protocol: note the flag, process the store, check the flag again.
    const before = flagsOf(dir, A).level0_complete;
    expect(before).toBe(true);
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${A}/${key}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
    const pending = h.run();
    await gate.reached;
    const after = flagsOf(dir, A).level0_complete;
    // The flag was cleared while the reader worked, so it discards its result.
    expect(after).toBe(false);
    expect(before === true && after === true).toBe(false);
    gate.release();
    await pending;
    expect(flagsOf(dir, A).level0_complete).toBe(true);
  });
});

describe.skipIf(!ready)("a flag never claims more than is on disk", () => {
  test("after a SIGKILL between the last rename and the manifest update the store is unmarked, and the next run marks it without fetching", async () => {
    const first = await h.run();
    const dir = first.versionDir;
    // The state that kill leaves: every object renamed and recorded, the manifest not yet updated.
    const manifestPath = join(dir, ".nemar/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const target = manifest.stores.find((s: { zarr: string }) => s.zarr === C);
    target.state = "in_progress";
    target.level0_complete = undefined;
    manifest.status = "in_progress";
    rewrite(manifestPath, JSON.stringify(manifest));
    expect(flagsOf(dir, C)).toEqual({ state: "in_progress", level0_complete: undefined });
    h.stand.requestLog.length = 0;
    const r = await h.run();
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 0 });
    expect(flagsOf(dir, C)).toEqual({ state: "complete", level0_complete: true });
    expect(h.stand.requests("", "GET").filter((q) => q.key.includes("/c/"))).toEqual([]);
  });

  test("the same, when the kill came before the last object's record was written: it is re-hashed, not fetched", async () => {
    const first = await h.run();
    const dir = first.versionDir;
    const lastKey = h.chunkKeys(C).at(-1) as string;
    const recordsPath = join(dir, storeRecordsPath(C));
    const records = JSON.parse(readFileSync(recordsPath, "utf8"));
    records.objects = records.objects.filter((o: { key: string }) => o.key !== lastKey);
    rewrite(recordsPath, JSON.stringify(records));
    const manifestPath = join(dir, ".nemar/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const target = manifest.stores.find((s: { zarr: string }) => s.zarr === C);
    target.state = "in_progress";
    target.level0_complete = undefined;
    rewrite(manifestPath, JSON.stringify(manifest));
    h.stand.requestLog.length = 0;
    const r = await h.run();
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 0, filesSkipped: 24 });
    expect(flagsOf(dir, C)).toEqual({ state: "complete", level0_complete: true });
    // No GET of the chunk: it was hashed and compared with a HEAD ETag.
    expect(h.stand.requests(`${ID}/zarr/${C}/${lastKey}`, "GET")).toEqual([]);
    expect(h.stand.requests(`${ID}/zarr/${C}/${lastKey}`, "HEAD")).toHaveLength(1);
    expect(h.recordsOf(dir, C).objects.find((o) => o.key === lastKey)).toMatchObject({
      algorithm: "md5-etag",
    });
  });

  test("during a download, level0_complete is seen before complete, and every flag is true to the disk", async () => {
    h.stand.pace = { chunkBytes: 4096, delayMs: 12 };
    const pending = h.run({ jobs: 1 });
    const manifestPath = () => join(h.root, ID, "zarr");
    const seen: Array<{ zarr: string; state?: string; l0?: boolean }> = [];
    const violations: string[] = [];
    let done = false;
    void pending.finally(() => {
      done = true;
    });
    for (let last = false; !last; ) {
      // One more look after the run has finished.
      last = done;
      let doc: {
        stores: Array<{ zarr: string; state: string; level0_complete?: boolean }>;
      } | null = null;
      try {
        const versions = await Array.fromAsync(
          new Bun.Glob("*/.nemar/manifest.json").scan(manifestPath()),
        );
        if (versions[0]) doc = JSON.parse(readFileSync(join(manifestPath(), versions[0]), "utf8"));
      } catch {
        // between the directory appearing and the first manifest
      }
      for (const s of doc?.stores ?? []) {
        seen.push({ zarr: s.zarr, state: s.state, l0: s.level0_complete });
        const dir = join(
          manifestPath(),
          (
            await Array.fromAsync(new Bun.Glob("*").scan({ cwd: manifestPath(), onlyFiles: false }))
          )[0] as string,
        );
        for (const [rel, bytes] of objectsOf(h.stand, ID, s.zarr)) {
          const isLevel0 =
            rel === "zarr.json" ||
            rel.startsWith("eeg_250hz/0/") ||
            rel === "eeg_250hz/zarr.json" ||
            rel.startsWith("events/");
          const needed = s.state === "complete" || (s.level0_complete === true && isLevel0);
          if (!needed) continue;
          const path = join(dir, s.zarr, rel);
          if (!existsSync(path) || !readFileSync(path).equals(Buffer.from(bytes))) {
            violations.push(
              `${s.zarr}/${rel} is claimed by ${s.state}/${s.level0_complete} but is not on disk`,
            );
          }
        }
      }
      await Bun.sleep(4);
    }
    await pending;
    expect(violations).toEqual([]);
    for (const zarr of [A, B, C]) {
      const mine = seen.filter((o) => o.zarr === zarr);
      const firstComplete = mine.findIndex((o) => o.state === "complete");
      const firstLevel0 = mine.findIndex((o) => o.l0 === true);
      expect(firstLevel0, `${zarr}: level0_complete was observed`).toBeGreaterThanOrEqual(0);
      expect(firstComplete, `${zarr}: complete was observed`).toBeGreaterThanOrEqual(0);
      expect(firstLevel0, `${zarr}: level0_complete comes before complete`).toBeLessThan(
        firstComplete,
      );
      expect(mine[firstLevel0]?.state).not.toBe("complete");
    }
  }, 60_000);
});

describe.skipIf(!ready)(
  "an events object gates both flags, and clears both before a repair",
  () => {
    const damage = (path: string, text: string) => {
      chmodSync(path, 0o644);
      writeFileSync(path, text);
      chmodSync(path, 0o444);
    };

    test("a damaged events chunk: both flags are cleared while the re-fetch is held, and set again after", async () => {
      const first = await h.run();
      const dir = first.versionDir;
      const rel = "events/onset/c/0";
      chmodSync(join(dir, A, rel), 0o644);
      truncateSync(join(dir, A, rel), 5);
      const gate = new Gate();
      h.stand.fault(`${ID}/zarr/${A}/${rel}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
      const pending = h.run();
      await gate.reached;
      expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: false });
      expect(existsSync(join(dir, A, rel))).toBe(false);
      expect(flagsOf(dir, B)).toEqual({ state: "complete", level0_complete: true });
      gate.release();
      expect(await pending).toMatchObject({ outcome: "complete", filesFetched: 1 });
      expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
      h.expectIdenticalToServer(dir);
    });

    for (const rel of ["events/zarr.json", "events/duration/zarr.json"]) {
      test(`a changed ${rel} on disk: both flags are cleared before the run goes on to fetch anything else`, async () => {
        const first = await h.run();
        const dir = first.versionDir;
        damage(join(dir, A, rel), JSON.stringify({ zarr_format: 3, node_type: "group" }));
        // events.parquet is fetched after planning, where a replaced zarr.json has already
        // cleared the flags: hold it and read the manifest.
        const gate = new Gate();
        h.stand.fault(`${ID}/zarr/events.parquet`, { kind: "hold", afterBytes: 0, gate, times: 1 });
        const pending = h.run();
        await gate.reached;
        expect(flagsOf(dir, A)).toEqual({ state: "in_progress", level0_complete: false });
        expect(flagsOf(dir, B)).toEqual({ state: "complete", level0_complete: true });
        gate.release();
        expect(await pending).toMatchObject({ outcome: "complete" });
        expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
        h.expectIdenticalToServer(dir);
      });
    }

    test("while an events chunk of a first download is outstanding, level0_complete is not set", async () => {
      const rel = "events/code/c/0";
      const gate = new Gate();
      h.stand.fault(`${ID}/zarr/${A}/${rel}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
      const pending = h.run({ jobs: 1 });
      await gate.reached;
      const dir = onlyVersionDir(h.root);
      // every level-0 chunk of A is on disk by now (level 0 comes first), but the events chunk is not
      expect(existsSync(join(dir, A, h.level0Chunk(A)))).toBe(true);
      expect(flagsOf(dir, A).level0_complete).not.toBe(true);
      gate.release();
      await pending;
      expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
    });
  },
);

describe.skipIf(!ready)("a planning failure leaves no claim standing", () => {
  for (const rel of ["eeg_250hz/0/zarr.json", "events/onset/zarr.json"]) {
    test(`a complete store whose ${rel} answers 503 on resume ends failed, both flags cleared`, async () => {
      const first = await h.run();
      const dir = first.versionDir;
      expect(flagsOf(dir, A)).toEqual({ state: "complete", level0_complete: true });
      h.stand.fault(`${ID}/zarr/${A}/${rel}`, { kind: "status", status: 503 });
      const r = await h.run();
      expect(r.outcome).toBe("failed");
      expect(flagsOf(dir, A)).toEqual({ state: "failed", level0_complete: false });
      // the other stores are not affected
      expect(flagsOf(dir, B)).toEqual({ state: "complete", level0_complete: true });
      expect(flagsOf(dir, C)).toEqual({ state: "complete", level0_complete: true });
      // and the files that were there are still there, whole
      h.expectIdenticalToServer(dir);
    });
  }
});
