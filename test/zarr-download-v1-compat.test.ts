/**
 * Copies written by the CLI before the zod 4 sync still read under zod 4 (epic #20, phase 5.1).
 *
 * `test/fixtures/zarr-download-v1/` was written by the epic tip before the upstream merge
 * (8bc3007a, zod 3), by the real downloader against the S3 stand-in
 * (`test/helpers/capture-download-v1-fixtures.ts`): a complete manifest, an in-progress one whose
 * stores are `level0_complete`, a superseded one, store records with `etag` and `last_modified`,
 * and the `owner.json` of a lock taken by `acquireDownloadLock`. `expected.json` holds what the
 * pre-sync `parseDownloadManifest`, `parseStoreRecords` and `inspectLock` read from each. Here
 * the post-sync code reads the same files and every field must be equal, extra fields included
 * (the schemas pass unknown fields through).
 *
 * The lock's `host`, `machine_id` and `boot_id` in the fixtures are placeholders. One test reads
 * the committed `owner.json` unchanged; the tests of taking the lock overwrite them.
 * The lock: the fixture's owner was a process of another machine and of the capture's time, so
 * the fields that name the machine and the process are replaced by this process's own (alive) or
 * a dead child's, and nothing else is touched. The pre-sync lock then behaves as it did: a second
 * run is refused while the owner is alive, and recovers the lock once the owner is dead.
 *
 * CI TIER: process. It spawns a child process to have a pid that is certainly dead.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { parseDownloadManifest, parseStoreRecords } from "../shared/contract/zarr-download";
import {
  LOCK_DIR_NAME,
  ZarrLockError,
  acquireDownloadLock,
  inspectLock,
  lockPathFor,
  processStartTime,
  readBootId,
  readMachineId,
  readPidNamespace,
} from "../src/lib/zarr-download/lock";

const FIXTURES = join(import.meta.dir, "fixtures", "zarr-download-v1");
const ID = "nm000001";
const expected = JSON.parse(readFileSync(join(FIXTURES, "expected.json"), "utf8")) as Record<
  string,
  unknown
>;

const filesBelow = (dir: string, rel = ""): string[] =>
  readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesBelow(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`],
  );
const read = (rel: string): unknown => JSON.parse(readFileSync(join(FIXTURES, rel), "utf8"));

const manifests = Object.keys(expected).filter((k) => k.endsWith("/manifest.json"));
const records = Object.keys(expected).filter((k) => k.includes("/.nemar/stores/"));
const LOCK_KEY = `lock/${ID}/.nemar/download.lock/owner.json`;

describe("the fixtures are what the pre-sync CLI wrote", () => {
  test("every fixture document has captured values, and every captured value a document", () => {
    const documents = filesBelow(FIXTURES).filter((f) => f !== "expected.json");
    expect(documents.sort()).toEqual(Object.keys(expected).sort());
  });

  test("they cover a complete, an in-progress and a superseded manifest and store records", () => {
    const parsed = manifests.map((m) => expected[m] as ReturnType<typeof parseDownloadManifest>);
    expect(parsed.some((m) => m.status === "complete" && m.superseded_by === undefined)).toBe(true);
    expect(
      parsed.some(
        (m) =>
          m.status === "in_progress" &&
          m.stores.length > 0 &&
          m.stores.every((s) => s.level0_complete === true && s.state === "in_progress"),
      ),
    ).toBe(true);
    expect(parsed.some((m) => m.superseded_by !== undefined)).toBe(true);
    const objects = records.flatMap(
      (r) => (expected[r] as ReturnType<typeof parseStoreRecords>).objects,
    );
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.every((o) => o.etag !== undefined && o.last_modified !== undefined)).toBe(true);
  });
});

describe("the post-sync parsers read them as the pre-sync ones did", () => {
  test.each(manifests)("manifest %s", (path) => {
    const parsed = parseDownloadManifest(read(path));
    const before = expected[path] as Record<string, unknown>;
    expect(parsed).toEqual(before as never);
    // Field by field, so a field that went missing or appeared is named.
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(before).sort());
    for (const key of Object.keys(before)) {
      expect((parsed as Record<string, unknown>)[key], key).toEqual(before[key]);
    }
  });

  test.each(records)("store records %s", (path) => {
    const parsed = parseStoreRecords(read(path));
    const before = expected[path] as { objects: Array<Record<string, unknown>> };
    expect(parsed).toEqual(before as never);
    expect(parsed.objects.length).toBe(before.objects.length);
    parsed.objects.forEach((object, i) => {
      const was = before.objects[i] as Record<string, unknown>;
      expect(Object.keys(object).sort()).toEqual(Object.keys(was).sort());
      for (const key of Object.keys(was))
        expect(object[key as keyof typeof object], key).toBe(was[key]);
    });
  });
});

describe("a lock written by the pre-sync CLI", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  /** A data root holding the fixture's lock, its machine fields replaced by `pid`'s and ours. */
  function rootWithLock(pid: number, startTime: string | null): string {
    const root = mkdtempSync(join(tmpdir(), "zarr-v1-lock-"));
    roots.push(root);
    const lock = lockPathFor(root, ID);
    mkdirSync(lock, { recursive: true });
    cpSync(
      join(FIXTURES, "lock", ID, ".nemar", LOCK_DIR_NAME, "owner.json"),
      join(lock, "owner.json"),
    );
    const owner = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"));
    writeFileSync(
      join(lock, "owner.json"),
      JSON.stringify({
        ...owner,
        host: hostname(),
        machine_id: readMachineId(),
        boot_id: readBootId(),
        pid_namespace: readPidNamespace(),
        pid,
        start_time: startTime,
      }),
    );
    return root;
  }

  test("is read, as committed, exactly as before", () => {
    const root = mkdtempSync(join(tmpdir(), "zarr-v1-lock-"));
    roots.push(root);
    cpSync(join(FIXTURES, "lock", ID, ".nemar", LOCK_DIR_NAME), lockPathFor(root, ID), {
      recursive: true,
    });
    expect(inspectLock(root, ID)).toStrictEqual(expected[LOCK_KEY] as never);
  });

  test("is read field by field as before", () => {
    const root = rootWithLock(process.pid, processStartTime(process.pid));
    const seen = inspectLock(root, ID);
    expect(seen.exists).toBe(true);
    const owner = (seen as { owner: Record<string, unknown> | null }).owner;
    expect(owner).not.toBeNull();
    const before = expected[LOCK_KEY] as { exists: true; owner: Record<string, unknown> };
    for (const key of ["token", "nemar_version", "command", "started_utc"]) {
      expect((owner as Record<string, unknown>)[key], key).toBe(before.owner[key]);
    }
    // The fields the fixture's reader saw are the fields this one sees.
    expect(Object.keys(owner as object).sort()).toEqual(Object.keys(before.owner).sort());
  });

  test("is refused while its owner is alive", async () => {
    const root = rootWithLock(process.pid, processStartTime(process.pid));
    const refusal = await acquireDownloadLock({
      root,
      datasetId: ID,
      command: "nemar zarr download nm000001",
    }).catch((err) => err);
    expect(refusal).toBeInstanceOf(ZarrLockError);
    expect((refusal as ZarrLockError).kind).toBe("held");
    expect((refusal as ZarrLockError).owner?.token).toBe(
      (expected[LOCK_KEY] as { owner: { token: string } }).owner.token,
    );
    expect(existsSync(join(lockPathFor(root, ID), "owner.json"))).toBe(true);
  });

  test("is recovered once its owner is dead", async () => {
    const child = Bun.spawnSync([process.execPath, "-e", "0"]);
    expect(child.exitCode).toBe(0);
    const root = rootWithLock(child.pid, "linux-ticks:1");
    const lock = await acquireDownloadLock({
      root,
      datasetId: ID,
      command: "nemar zarr download nm000001",
    });
    try {
      expect(lock.owner.pid).toBe(process.pid);
      expect(
        (
          JSON.parse(readFileSync(join(lockPathFor(root, ID), "owner.json"), "utf8")) as {
            token: string;
          }
        ).token,
      ).toBe(lock.owner.token);
    } finally {
      lock.release();
    }
    expect(existsSync(lockPathFor(root, ID))).toBe(false);
  });
});
