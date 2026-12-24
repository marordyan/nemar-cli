/**
 * The move of a private dataset from its public root to `prepublish/` (ADR 0194, #3323), driven through the
 * admin route over the world of `helpers/moving-dataset.ts`. After every request the Worker makes, in every test,
 * it is asked whether a stranger could read any file of the dataset; and at the end whether anything was lost.
 * `test/storage-migrate-cli.test.ts` has the same with the real CLI and a real git-annex.
 *
 * The copies are made small by the promotion's test limits: an object over 6 MiB goes in parts of 5 MiB.
 *
 * CI TIER: unit-pure. Offline: a request to any other host answers 503 here, and is a failure.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { type StorageRoot, annexMarkerKey } from "../../shared/storage-location.js";
import {
  BucketPolicyFullError,
  MAX_BUCKET_POLICY_BYTES,
  addPrivateDataset,
  buildPublicAccessPolicy,
  isDerivativesPrivate,
  policyByteSize,
} from "../src/services/bucket-policy";
import { deleteDatasetCascade } from "../src/services/deletion";
import {
  claimDirectPublication,
  releaseDirectPublication,
} from "../src/services/direct-publication";
import {
  type MovedLookResult,
  lookAtMovedDatasets,
  lookProblem,
  runMovedDatasetsLook,
} from "../src/services/migration-entry";
import { beginMove, copiesOf } from "../src/services/migration-record";
import { OldFilesStay, deleteOldFiles } from "../src/services/old-files";
import { promoteForApproval } from "../src/services/promotion";
import {
  dropMovedEntries,
  markDatasetPrivate,
  markDatasetPublic,
  rewriteDerivativeCarveOuts,
  s3OptionsFromEnv,
} from "../src/services/s3";
import { listObjectsAfter, listTopFolders } from "../src/services/s3-object-copy";
import { cleanStagedCopies } from "../src/services/staged-cleanup";
import { atMostAtOnce } from "../src/services/staged-copy";
import { policyWriteContext } from "../src/services/storage-policy-alert";
import { applyDatasetVisibility } from "../src/services/visibility";
import { sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { interceptingD1 } from "./helpers/d1";
import { type Answer, type MovingWorld, startMovingWorld } from "./helpers/moving-dataset";
import { ADMIN_MAIL, BUCKET, DAY, UUID, sha256Key, text } from "./helpers/promoted-dataset";

const ID = "nm098701";
const MIB = 1024 ** 2;
const OLD = `${ID}/`;
const NEW = `prepublish/${ID}/`;
const marker = (root: string) => annexMarkerKey(root as StorageRoot);

const md5 = (data: Uint8Array) => createHash("md5").update(data).digest("hex");
const dataFile = (words: string) => `objects/${sha256Key(text(words))}`;
const DATA = dataFile("a recording");
const FILES: Record<string, Uint8Array> = {
  [DATA]: text("a recording"),
  [dataFile("another")]: text("another"),
  [`objects/MD5E-s8--${md5(text("an md5 k"))}.edf`]: text("an md5 k"),
  "objects/WORM-s9-m17--sub-01/eeg/notes.txt": text("no digest"),
  "objects/URL--http://example.org//a/b.edf": text("from the web"),
  "version/v0.1.0.json": text('{"a":1}'),
  "zarr/a store/.zattrs+x": text("{ }"),
  "nemar-derivatives/run/file.json": text("{}"),
  "qa/report.html": text("<p>"),
};
const LATE = dataFile("arrived late");
const late = text("arrived late");
const ZIPS = [`archives/${ID}_v0.1.0.zip`, "archives/v0.1.0.zip"];
/** So many small data files. */
const many = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [dataFile(`file ${i}`), text(`file ${i}`)]),
  );

let w: MovingWorld;
let before: Map<string, string>;
const realError = console.error;
const realWarn = console.warn;

const state = (answer: Answer) => answer.body.state;
const at = (key: string) => w.s3.current(BUCKET, key);
const put = (key: string, data: Uint8Array, opts?: Parameters<MovingWorld["s3"]["putObject"]>[3]) =>
  w.s3.putObject(BUCKET, key, data, opts);
/** What the dataset is read as, at one of its two places; archives are built again and not part of it. */
const contents = (root: string) =>
  new Map(
    w
      .live(root)
      .filter((key) => !key.startsWith(`${root}archives/`))
      .map((key) => [key.slice(root.length), w.read(key) as string]),
  );

function legacy(files = FILES, row?: Record<string, unknown>): void {
  const zips = Object.fromEntries(ZIPS.map((zip) => [zip, text("zip")]));
  w.legacy(ID, { ...files, ...zips }, row);
  before = contents(OLD);
}

/** The recorded place on origin's git-annex branch, by the line that counts: the latest. */
function recorded(): string {
  const lines = w
    .recordedLog(ID)
    .split("\n")
    .map((line) => ({
      at: Number.parseFloat(/timestamp=([\d.]+)s/.exec(line)?.[1] ?? ""),
      prefix: /fileprefix=(\S+)/.exec(line)?.[1] as string,
    }));
  return lines.sort((a, b) => b.at - a.at)[0]?.prefix as string;
}

type Point = "migrating" | "copying" | "prepublish" | "clearing" | "emptied" | "done";
/** From the beginning to a point of the move. */
async function reach(point: Point): Promise<void> {
  expect(state((await w.through(ID)).last)).toBe("waiting");
  expect(w.where(ID).storage_location).toBe("migrating");
  if (point === "migrating") return;
  w.later(ID, 3);
  if (point === "copying") {
    w.limits = { requests: 12, inFlight: 1 };
    for (let i = 0; i < 3; i++) expect(state(await w.move(ID))).toBe("more");
    w.limits = {};
    expect(w.live(NEW).length).toBeGreaterThan(1);
    expect(w.where(ID).storage_location).toBe("migrating");
    return;
  }
  expect(state((await w.through(ID)).last)).toBe("waiting");
  expect(w.where(ID).storage_location).toBe("prepublish");
  if (point === "prepublish") return;
  w.later(ID, 3);
  if (point === "clearing") {
    // Stopped by S3 after the first deletes.
    w.s3.inject("DeleteObject", { status: 403, code: "AccessDenied", after: 2, times: 1 });
    w.limits = { inFlight: 1 };
    expect((await w.through(ID)).last.status).toBe(500);
    w.limits = {};
    expect(w.s3.opCount("DeleteObject")).toBe(3);
    return;
  }
  expect(state((await w.through(ID)).last)).toBe("waiting");
  expect(w.live(OLD)).toEqual([]);
  expect(w.moveRecord(ID).emptied_at).toBeTruthy();
  if (point === "emptied") return;
  w.later(ID, 8);
  expect(state((await w.through(ID)).last)).toBe("done");
}
const finish = () => w.drive(ID, (a) => state(a) === "done");

/** The end: all of it under `prepublish/`, nothing current at `<id>/`, no entry, nothing locked. */
function expectMoved(files = before): void {
  expect(contents(NEW)).toEqual(files);
  expect(w.live(OLD)).toEqual([]);
  expect(w.live(`${NEW}archives/`)).toEqual([]);
  expect(w.where(ID)).toEqual({ storage_location: "prepublish", visibility: "private" });
  expect(w.hasEntry(ID)).toBe(false);
  expect(recorded()).toBe(`${NEW}objects/`);
  expect(w.live(NEW).filter((key) => at(key)?.lock)).toEqual([]);
  expectPlainDeletes();
}
/** Back where it was, and complete. */
function expectBack(files = before): void {
  expect(contents(OLD)).toEqual(files);
  expect(w.where(ID)).toEqual({ storage_location: "public", visibility: "private" });
  expect(w.hasEntry(ID)).toBe(true);
  expect(recorded()).toBe(`${OLD}objects/`);
  expect(w.live(OLD).filter((key) => at(key)?.lock)).toEqual([]);
  expectPlainDeletes();
}
/** Every version of a deleted file is still in the bucket's history, and no delete marker was removed. */
function expectPlainDeletes(): void {
  expect(w.s3.calls("DeleteObject").filter((call) => call.versionId)).toEqual([]);
  expect(w.s3.opCount("DeleteObjects")).toBe(0);
}

beforeEach(async () => {
  console.error = () => {};
  console.warn = () => {};
  w = await startMovingWorld();
});
afterEach(() => {
  const { exposed, strangers } = w;
  w.stop();
  console.error = realError;
  console.warn = realWarn;
  expect(exposed).toEqual([]);
  expect(strangers).toEqual([]);
});

/** A dataset that has moved, by its rows alone: its entry was left behind, so that is all there is to look at. */
function movedRow(id: string): void {
  w.db
    .query(
      "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, storage_location) SELECT ?, 'x', MAX(id), 'private', 'prepublish' FROM users",
    )
    .run(id);
  w.db
    .query(
      `INSERT INTO dataset_migrations (dataset_id, run_id, started_at, migrated_at, emptied_at)
       VALUES (?, 'x', '2026-01-01', '2026-01-01', '2026-01-01')`,
    )
    .run(id);
}

describe("a whole move", () => {
  test("every folder but archives, compared, nothing locked; the entry goes last", async () => {
    legacy();
    const large = new Uint8Array(12 * MIB).fill(7);
    put(`${OLD}objects/${sha256Key(large)}`, large);
    before = contents(OLD);
    w.limits = { singleCopyMaxBytes: 6 * MIB, partBytes: 5 * MIB };
    w.s3.setTagged(BUCKET, `${OLD}${ZIPS[0]}`);

    // 1 and 2. Checked in one call, and closed.
    const begun = await w.move(ID);
    expect(begun.status, JSON.stringify(begun.body)).toBe(200);
    expect(begun.body).toMatchObject({
      state: "waiting",
      step: "copy",
      archives: { files: 2, bytes: 6 },
    });
    expect(Date.parse(begun.body.wait_until as string) - Date.now()).toBeGreaterThan(128 * 60_000);
    expect(w.where(ID).storage_location).toBe("migrating");
    expect(contents(NEW).size).toBe(0);
    // 3. It does not go on before its time, and says the same again.
    expect((await w.move(ID)).body).toMatchObject({ state: "waiting", step: "copy" });
    w.later(ID, 2.1);
    expect((await w.move(ID)).body).toMatchObject({ state: "waiting", step: "copy" });
    expect(w.s3.opCount("CopyObject")).toBe(0);
    w.later(ID, 0.1);

    // 4. Copied, in place on the branch, and then the row. The old files are all there.
    const moved = (await w.through(ID)).last;
    expect(moved.body, JSON.stringify(moved.body)).toMatchObject({
      state: "waiting",
      step: "clear",
    });
    expect(w.where(ID).storage_location).toBe("prepublish");
    expect(contents(NEW)).toEqual(before);
    expect(contents(OLD)).toEqual(before);
    expect(recorded()).toBe(`${NEW}objects/`);
    expect(w.hasEntry(ID)).toBe(true);
    expect(w.s3.opCount("PutObjectRetention")).toBe(0);
    expect(w.s3.opCount("DeleteObject")).toBe(0);
    expect(w.live(`${NEW}archives/`)).toEqual([]);
    expect(
      w.db.query("SELECT archive_status, archive_size FROM datasets WHERE dataset_id = ?").get(ID),
    ).toEqual({ archive_status: null, archive_size: null });
    // The marker before any other object, and every copy names the version it was listed as.
    expect(w.s3.calls("CopyObject")[0]?.key).toBe(marker(NEW));
    for (const c of [...w.s3.calls("CopyObject"), ...w.s3.calls("UploadPartCopy")]) {
      expect(c.ifMatch, c.key).toMatch(/^"[0-9a-f]{32}"$/);
    }

    // 5 and 6. Not before its time; then the old files go, zips and all.
    expect((await w.move(ID)).body).toMatchObject({ state: "waiting", step: "clear" });
    expect(w.s3.opCount("DeleteObject")).toBe(0);
    w.later(ID, 2.2);
    const emptied = (await w.through(ID)).last;
    expect(emptied.body, JSON.stringify(emptied.body)).toMatchObject({
      state: "waiting",
      step: "drop",
    });
    expect(w.live(OLD)).toEqual([]);
    expect(w.hasEntry(ID)).toBe(true);

    // 7. The entry last of all.
    w.later(ID, 5);
    const done = (await w.through(ID)).last;
    expect(done.body).toMatchObject({ state: "done", step: "over" });
    expectMoved();
    for (const other of ["nm000111", "nm000222"]) expect(w.hasEntry(other)).toBe(true);
    expect(w.audits(ID)).toEqual(["begun", "moved", "clearing", "emptied", "entry_dropped"]);
    const after = w.moveRecord(ID);
    expect(after).toMatchObject({ progress: null, multipart: null, lease: null, stopped_at: null });
    expect(after.migrated_at).toBeTruthy();
    // And nothing more is done when it is asked again.
    const writes = () => w.s3.log.filter(({ op }) => /^(Put|Copy|Delete|Create|Upload)/.test(op));
    const asked = writes().length;
    expect(asked).toBeGreaterThan(0);
    expect(state(await w.move(ID))).toBe("done");
    expect(writes().length).toBe(asked);
  });

  test("an entry of its own that goes makes the policy smaller by its length", async () => {
    legacy();
    const size = policyByteSize(w.policy());
    await reach("done");
    expect(policyByteSize(w.policy())).toBe(size - `"arn:aws:s3:::${BUCKET}/${ID}/*",`.length);
  });

  test("in many small calls it is the same", async () => {
    legacy({ ...FILES, ...many(70) });
    w.s3.setPageSize(30);
    w.limits = { requests: 25, inFlight: 2 };
    let calls = 0;
    for (;;) {
      const { last, calls: n } = await w.through(ID);
      calls += n;
      if (state(last) === "done") break;
      expect(state(last), JSON.stringify(last.body)).toBe("waiting");
      w.later(ID, 8);
    }
    expect(calls).toBeGreaterThan(20);
    expectMoved();
  });

  test("a dataset with no data file and no git-annex branch", async () => {
    legacy({ "version/v0.1.0.json": text("{}") });
    w.s3.putDeleteMarker(BUCKET, marker(OLD));
    Bun.spawnSync(["git", "--git-dir", `${w.origins}/${ID}.git`, "branch", "-D", "git-annex"]);
    before = contents(OLD);
    await finish();
    expect(contents(NEW)).toEqual(before);
    expect(w.live(OLD)).toEqual([]);
    expect(w.hasEntry(ID)).toBe(false);
  });

  test("a dry run at every point changes nothing at all", async () => {
    legacy();
    // The probe object of prepublish/ is made by whoever looks first.
    await w.move(ID, { execute: false });
    const everything = () =>
      JSON.stringify([
        w.where(ID),
        w.moveRecord(ID),
        [...w.s3.snapshot()].map(([key, versions]) => [key, versions.length]),
        w.s3.bucketPolicy(),
        w.audits(ID),
        w.recordedLog(ID),
      ]);
    const look = async (action: string) => {
      const was = everything();
      const answer = await w.call("POST", `/admin/storage/migrations/${ID}`, { action });
      expect(answer.body.executed ?? false).toBe(false);
      expect(everything()).toBe(was);
      return answer;
    };
    const ready = await look("move");
    expect(ready.body).toMatchObject({ state: "ready", step: "check", progress: { files: 5 } });
    const seen: unknown[] = [];
    for (;;) {
      await w.through(ID);
      seen.push((await look("move")).body.state);
      await look("rollback");
      if (w.moveRecord(ID).entry_dropped_at) break;
      w.later(ID, 8);
      seen.push((await look("move")).body.state);
      await look("rollback");
    }
    expect(seen).toEqual(["waiting", "ready", "waiting", "ready", "done"]);
    expectMoved();
  });
});

describe("what it asks before anything is changed", () => {
  async function refused(code: string, status = 409): Promise<Answer> {
    const answer = await w.move(ID);
    expect(answer.body, JSON.stringify(answer.body)).toMatchObject({ code });
    expect(answer.status).toBe(status);
    expect(w.where(ID).storage_location).toBe("public");
    expect(w.moveRecord(ID)).toBeNull();
    expect(w.s3.opCount("CopyObject") + w.s3.opCount("DeleteObject")).toBe(0);
    expect(w.audits(ID)).toEqual([]);
    // The dry run says the same.
    const dry = await w.call("POST", `/admin/storage/migrations/${ID}`, { action: "move" });
    expect(dry.body.code).toBe(code);
    return answer;
  }

  const UNMOVABLE: Array<[string, string]> = [
    ["published before", "UPDATE datasets SET first_published_at = datetime('now')"],
    ["a concept DOI", "UPDATE datasets SET concept_doi = '10.82901/nemar.x'"],
    ["a version DOI", "UPDATE datasets SET latest_version_doi = '10.82901/nemar.x.v1.0.0'"],
    ["withdrawn", "UPDATE datasets SET withdrawn_at = datetime('now')"],
    [
      "a recorded version",
      `INSERT INTO dataset_versions (dataset_id, version, doi) VALUES ('${ID}', '1.0.0', '10.82901/x')`,
    ],
    [
      "promoted before",
      `INSERT INTO dataset_promotions (dataset_id, run_id, started_at) VALUES ('${ID}', 'x', datetime('now'))`,
    ],
    ["a request that was published", "UPDATE publication_requests SET status = 'published'"],
    ["an approval that is running", "UPDATE publication_requests SET status = 'approving'"],
    [
      "an approval that was just sent to its workflow",
      "UPDATE publication_requests SET approval_dispatched_at = datetime('now')",
    ],
    [
      "a publication that has changed something",
      `UPDATE publication_requests SET steps_completed = '["ci_check","s3_public_read"]'`,
    ],
    [
      "a publication that was cut off in a step",
      "UPDATE publication_requests SET current_step = 's3_public_read'",
    ],
    [
      "on the owner's list",
      `INSERT INTO storage_exceptions (dataset_id, reason) VALUES ('${ID}', 'too large')`,
    ],
  ];
  test.each<[string, string]>([
    ...UNMOVABLE,
    ["a mirror", "UPDATE datasets SET source = 'openneuro'"],
    ["an exemplar", "UPDATE datasets SET is_exemplar = 1"],
    ["no repository", "UPDATE datasets SET github_repo = NULL"],
  ])("refused, and listed so: %s", async (_name, sql) => {
    legacy();
    w.db.run(sql);
    const answer = await refused("not_movable");
    const list = await w.call("GET", "/admin/storage/migrations");
    const [listed] = list.body.datasets as Array<{ blocked: string }>;
    expect(answer.body.error).toContain(listed?.blocked as string);
  });

  test.each(UNMOVABLE)("the statement that begins it asks again: %s", async (_name, sql) => {
    legacy();
    // After every question was answered: the last request before the row changes lists the archives.
    const real = globalThis.fetch;
    let listed = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await real(input, init);
      const asked = new URL(input instanceof Request ? input.url : String(input)).searchParams;
      if (asked.get("prefix") === `${OLD}archives/`) {
        listed += 1;
        w.db.run(sql);
      }
      return response;
    }) as typeof fetch;
    const answer = await w.move(ID);
    globalThis.fetch = real;
    expect(listed).toBe(1);
    expect(answer.body.code, JSON.stringify(answer.body)).toBe("changed_meanwhile");
    expect(w.where(ID).storage_location).toBe("public");
    expect(w.moveRecord(ID)).toBeNull();
    expect(w.audits(ID)).toEqual([]);
  });

  test("a public dataset is refused", async () => {
    legacy();
    w.mayBePublic(ID);
    w.db.run("UPDATE datasets SET visibility = 'public'");
    expect((await w.move(ID)).body).toMatchObject({ code: "not_movable" });
    expect(w.moveRecord(ID)).toBeNull();
  });

  test("without an open request it needs the depositor's word, and keeps it", async () => {
    legacy();
    w.db.run("DELETE FROM publication_requests");
    expect((await w.move(ID)).body.code).toBe("publication_not_intended");
    expect(w.moveRecord(ID)).toBeNull();
    const dry = await w.call("POST", `/admin/storage/migrations/${ID}`, { action: "move" });
    expect(dry.body).toMatchObject({ state: "ready" });
    expect(dry.body.message).toContain("--publication-intended");
    const said = "wrote on 2026-12-01 that it goes with their paper";
    expect(state(await w.move(ID, { publication_intended: said }))).toBe("waiting");
    expect(w.moveRecord(ID).publication_intended).toBe(said);
  });

  test("the policy has to keep both places private", async () => {
    legacy();
    w.mayBePublic(ID);
    const policy = w.s3.bucketPolicy() as string;
    w.loseEntry(ID);
    await refused("old_place_open");
    w.s3.setBucketPolicy(JSON.parse(policy.replace(`"arn:aws:s3:::${BUCKET}/prepublish/*",`, "")));
    await refused("prepublish_not_private");
  });

  const lockFor = (ms: number) => ({
    lockMode: "GOVERNANCE",
    lockUntil: new Date(Date.now() + ms),
  });
  type Lock = Parameters<MovingWorld["s3"]["putObject"]>[3];
  const WRONG: Array<[name: string, path: string, words: string, code: string, opts?: Lock]> = [
    ["a folder nobody knows", "other/file.txt", "x", "unknown_files"],
    ["a file beside the folders", "file.txt", "x", "unknown_files"],
    ["a zip that is no version's", "archives/mine.zip", "x", "file_not_right"],
    ["a data file of the wrong size", dataFile("full"), "ful", "file_not_right"],
    ["a dot segment in a key", "objects/URL--http&c%%x/../y", "x", "file_not_right"],
    ["a dot segment elsewhere", "zarr/../version/x", "x", "file_not_right"],
    ["no key of git-annex", "objects/notes.txt", "x", "file_not_right"],
    [
      "a data file nothing can be compared by",
      "objects/WORM-s1-m1--x",
      "x",
      "file_not_right",
      { noChecksum: true },
    ],
    ["a locked data file", dataFile("locked"), "locked", "file_not_right", lockFor(30_000 * DAY)],
    ["another file with a short lock", "qa/locked.html", "x", "file_not_right", lockFor(DAY)],
    ["a locked zip", `archives/${ID}_v0.2.0.zip`, "x", "file_not_right", lockFor(DAY)],
  ];
  test.each(WRONG.map(([name, path, words, code, opts]) => ({ name, path, words, code, opts })))(
    "refused, and named: $name",
    async ({ path, words, code, opts }) => {
      legacy();
      put(`${OLD}${path}`, text(words), opts);
      const answer = await refused(code);
      expect(answer.body.key).toBe(path.startsWith("other") ? `${OLD}other/` : `${OLD}${path}`);
      expect(answer.body.error).not.toContain(path);
    },
  );

  test("a file of another folder that was made in parts without a checksum is refused", async () => {
    legacy();
    put(`${OLD}zarr/big`, text("x"), { noChecksum: true });
    (at(`${OLD}zarr/big`) as { etag: string }).etag = `"${"0".repeat(32)}-2"`;
    expect((await refused("file_not_right")).body.key).toBe(`${OLD}zarr/big`);
  });

  test("a place that is not free is refused, and a copy from before is not in the way", async () => {
    legacy();
    put(`${NEW}version/other.json`, text("{}"));
    expect((await refused("destination_not_empty")).body.key).toBe(`${NEW}version/other.json`);
    w.s3.putDeleteMarker(BUCKET, `${NEW}version/other.json`);
    put(marker(NEW), text(UUID.replace("1", "2")));
    await refused("destination_not_empty");
    w.s3.putDeleteMarker(BUCKET, marker(NEW));
    put(`${NEW}${DATA}`, text("a recording"));
    expect(state(await w.move(ID))).toBe("waiting");
  });

  test("a git-annex branch that cannot take the place is refused", async () => {
    legacy();
    w.pushRemoteLine(ID, w.stagedLine(ID, 1_790_000_000).replace("1111", "3333"));
    await refused("git_annex");
  });

  test.each(["ListObjectsV2", "HeadObject", "GetBucketPolicy"] as const)(
    "%s fails: an error, and nothing begins",
    async (op) => {
      legacy();
      w.s3.inject(op, { status: 403, code: "AccessDenied", times: 1 });
      expect((await w.move(ID)).status).toBeGreaterThanOrEqual(500);
      expect(w.where(ID).storage_location).toBe("public");
      expect(w.moveRecord(ID)).toBeNull();
    },
  );
});

describe("it is not begun by accident", () => {
  const url = `/admin/storage/migrations/${ID}`;
  beforeEach(() => legacy());
  const nothingBegan = () => {
    expect(w.moveRecord(ID)).toBeNull();
    expect(w.where(ID).storage_location).toBe("public");
  };

  test.each<[string, unknown, string]>([
    ["no confirmation", { action: "move", execute: true }, "not_confirmed"],
    ["another id", { action: "move", execute: true, confirm: "nm098702" }, "not_confirmed"],
    ["a key nobody knows", { action: "move", exceute: true, confirm: ID }, "invalid_body"],
    ["no action", { execute: true, confirm: ID }, "invalid_body"],
    ["execute as text", { action: "move", execute: "true", confirm: ID }, "invalid_body"],
    ["a list of ids", { action: "move", execute: true, confirm: [ID] }, "invalid_body"],
    ["no object", "move", "invalid_body"],
    [
      "too short a word for what the depositor said",
      { action: "move", execute: true, confirm: ID, publication_intended: "yes" },
      "invalid_body",
    ],
  ])("%s", async (_name, body, code) => {
    expect(await w.call("POST", url, body)).toMatchObject({ status: 400, body: { code } });
    nothingBegan();
  });

  test("an id that is none, and one that does not exist", async () => {
    expect((await w.call("POST", "/admin/storage/migrations/nm12", {})).status).toBe(400);
    expect(await w.move("nm098799")).toMatchObject({ status: 404, body: { code: "not_found" } });
  });

  test("a member, and nobody", async () => {
    w.db.run("UPDATE users SET role = 'member'");
    expect((await w.move(ID)).status).toBe(403);
    expect((await w.call("GET", "/admin/storage/migrations")).status).toBe(403);
    const headers = { Authorization: "" };
    const body = { action: "move", execute: true, confirm: ID };
    expect((await w.call("POST", url, body, { headers })).status).toBe(401);
    nothingBegan();
  });
});

describe("while its files are being moved", () => {
  const JOB = {
    headers: { "X-Webhook-Token": "standin-token" },
    env: { NEMAR_WEBHOOK_TOKEN: "standin-token" },
  };
  async function moving(location: "migrating" | "returning"): Promise<void> {
    legacy();
    if (location === "migrating") return reach("copying");
    await reach("prepublish");
    expect(state(await w.move(ID, { action: "rollback" }))).toBe("waiting");
  }

  test.each(["migrating", "returning"] as const)(
    "%s: nothing is written, nothing is published, and readers go on",
    async (location) => {
      await moving(location);
      expect(w.where(ID).storage_location).toBe(location);
      const writes = () =>
        w.s3.opCount("PutObject") + w.s3.opCount("CopyObject") + w.s3.opCount("PutBucketPolicy");
      const count = writes();
      for (const [path, body] of [
        [`/datasets/${ID}/upload-credentials`, {}],
        [`/datasets/${ID}/upload-urls`, { files: ["a.edf"] }],
        [`/admin/datasets/${ID}/manifest/0.1.0`, {}],
      ] as const) {
        const answer = await w.call("POST", path, body);
        expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(409);
        expect(answer.body, path).toMatchObject({ code: "migration_running", dataset_id: ID });
        expect(answer.body.error).toContain("nothing can be added");
      }

      // A publication, by each way there is.
      w.screensClean(ID);
      const approve = await w.call("POST", `/admin/publish/${ID}/approve`, { skip_ci_check: true });
      expect(approve, JSON.stringify(approve.body)).toMatchObject({
        status: 409,
        body: { code: "migration_running" },
      });
      expect(
        w.db.query("SELECT status, current_step FROM publication_requests").get() as object,
      ).toEqual({ status: "requested", current_step: null });
      const direct = await w.call("POST", `/datasets/${ID}/publish`, {});
      expect(direct, JSON.stringify(direct.body)).toMatchObject({
        status: 409,
        body: { code: "migration_running" },
      });
      expect(await applyDatasetVisibility(w.env(), ID, "public")).toMatchObject({
        ok: false,
        stage: "not_promotable",
      });
      expect(w.where(ID)).toEqual({ storage_location: location, visibility: "private" });
      expect(writes()).toBe(count);
      expect(w.hasEntry(ID)).toBe(true);

      // Reading goes on from the place that is complete.
      const manifest = await w.call("GET", `/datasets/${ID}/manifest/0.1.0`);
      expect(manifest).toEqual({ status: 200, body: { a: 1 } });
      const where = await w.call("GET", `/webhooks/storage-location/${ID}`, undefined, JOB);
      const root = location === "migrating" ? OLD : NEW;
      expect(where.body).toEqual({ dataset_id: ID, location, root });
    },
  );

  test("an approval that read the row before the move began is refused at its mark", async () => {
    legacy();
    w.screensClean(ID);
    // The row changes between the approval's first look and the statement that marks the request.
    w.next("GetBucketPolicy", () => {
      w.db.run("UPDATE datasets SET storage_location = 'migrating'");
    });
    const approve = await w.call("POST", `/admin/publish/${ID}/approve`, { skip_ci_check: true });
    expect(approve, JSON.stringify(approve.body)).toMatchObject({
      status: 409,
      body: { error: "request_changed" },
    });
    expect(w.db.query("SELECT status FROM publication_requests").get()).toEqual({
      status: "requested",
    });
    expect(w.hasEntry(ID)).toBe(true);
  });

  test("a failed archive job is not started again, and one that wrote to the old place is not believed", async () => {
    await moving("migrating");
    const report = (body: object) =>
      w.call("POST", "/webhooks/archive-ready", { dataset_id: ID, version: "0.1.0", ...body }, JOB);
    const archive = () =>
      w.db
        .query("SELECT archive_status, archive_retry_count FROM datasets WHERE dataset_id = ?")
        .get(ID) as object;
    expect((await report({ status: "failed" })).status).toBe(200);
    expect(archive()).toEqual({ archive_status: "failed", archive_retry_count: 0 });
    expect(state((await w.through(ID)).last)).toBe("waiting");
    await report({ status: "ready", size: 3 });
    expect(archive()).toEqual({ archive_status: null, archive_retry_count: 0 });
  });

  test("two calls at once: one works, the other is told, and nothing is done twice", async () => {
    legacy({ ...FILES, ...many(30) });
    await reach("migrating");
    w.later(ID, 3);
    const both = await Promise.all([w.move(ID), w.move(ID)]);
    expect(both.map((a) => a.body.code ?? a.body.state).sort()).toEqual([
      "migration_busy",
      "waiting",
    ]);
    w.later(ID, 3);
    const three = await Promise.all([w.move(ID), w.move(ID), w.move(ID, { action: "rollback" })]);
    expect(three.filter((a) => a.body.code === "migration_busy")).toHaveLength(2);
    await finish();
    expectMoved();
    for (const key of w.live(NEW)) expect(w.s3.versions(BUCKET, key), key).toHaveLength(1);
    expect(w.audits(ID)).toEqual(["begun", "moved", "clearing", "emptied", "entry_dropped"]);
  });

  test("a call that was cut off holds the dataset for a quarter of an hour, and no longer", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    const lease = (until: string) =>
      w.db.run(
        `UPDATE dataset_migrations SET lease = 'x', lease_until = datetime('now', '${until}')`,
      );
    lease("+15 minutes");
    expect((await w.move(ID)).body.code).toBe("migration_busy");
    lease("-1 seconds");
    expect(state((await w.through(ID)).last)).toBe("waiting");
    expect(w.moveRecord(ID)).toMatchObject({ lease: null, lease_until: null });
  });
});

type Op = Parameters<MovingWorld["s3"]["inject"]>[0];
const fail = (op: Op, after: number) =>
  w.s3.inject(op, { status: 403, code: "AccessDenied", after, times: 1 });
/** The next change of a row that is `when` fails. */
const failRow = (table: string, when: string) =>
  w.db.run(
    `CREATE TRIGGER cut BEFORE UPDATE ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'D1 is away'); END`,
  );
function mend(): void {
  w.annexBranchAway = false;
  w.db.run("DROP TRIGGER IF EXISTS cut");
  w.s3.clearFaults();
}

describe("stopped, and run again", () => {
  /** Where a call is cut, by a request that fails. */
  const CUTS: Array<[string, Point, () => void]> = [
    ["the first copy", "migrating", () => fail("CopyObject", 0)],
    ["a later copy", "migrating", () => fail("CopyObject", 4)],
    ["a copy, before it was compared", "migrating", () => fail("HeadObject", 3)],
    ["a listing while copying", "migrating", () => fail("ListObjectsV2", 3)],
    [
      "the git-annex branch",
      "migrating",
      () => {
        w.annexBranchAway = true;
      },
    ],
    [
      "the row, after the branch",
      "migrating",
      () => failRow("datasets", "NEW.storage_location = 'prepublish'"),
    ],
    ["the look for late files", "prepublish", () => fail("ListObjectsV2", 2)],
    ["the first delete", "prepublish", () => fail("DeleteObject", 0)],
    ["a later delete", "prepublish", () => fail("DeleteObject", 5)],
    [
      "the record of the empty place",
      "prepublish",
      () => failRow("dataset_migrations", "NEW.emptied_at IS NOT NULL"),
    ],
    ["the policy's write", "emptied", () => fail("PutBucketPolicy", 0)],
    ["the policy's read-back", "emptied", () => fail("GetBucketPolicy", 1)],
    [
      "the record of the dropped entry",
      "emptied",
      () => failRow("dataset_migrations", "NEW.entry_dropped_at IS NOT NULL"),
    ],
  ];

  test.each(CUTS)("at %s", async (_name, point, cut) => {
    legacy();
    await reach(point);
    w.later(ID, 8);
    cut();
    const stopped = (await w.through(ID)).last;
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(500);
    expect(stopped.body.code).toBe("migration_stopped");
    expect(stopped.body.error).toContain("run the same command again");
    expect(w.moveRecord(ID).stopped_reason).toBeTruthy();
    expect(w.moveRecord(ID).lease).toBeNull();
    // Wherever it was cut, the dataset is complete at the place it is read from.
    const root = w.where(ID).storage_location === "migrating" ? OLD : NEW;
    expect(contents(root)).toEqual(before);
    // And the record asks for the entry until it is known to be of no use.
    expect(w.moveRecord(ID).entry_dropped_at).toBeNull();
    mend();
    await finish();
    expectMoved();
    expect(w.moveRecord(ID).stopped_reason).toBeNull();
  });

  test("a copy that is there already and is not right is made again, in every folder", async () => {
    legacy();
    await reach("migrating");
    // As long as the right one, and there before the copying: only a comparison tells them apart.
    const worm = "objects/WORM-s9-m17--sub-01/eeg/notes.txt";
    for (const path of [DATA, worm, "version/v0.1.0.json"]) {
      put(`${NEW}${path}`, text("#".repeat((before.get(path) as string).length)));
    }
    w.later(ID, 3);
    expect(state((await w.through(ID)).last)).toBe("waiting");
    expect(contents(NEW)).toEqual(before);
    await finish();
    expectMoved();
  });

  test("a file whose bytes are not its key's: named, repaired, and it goes on", async () => {
    legacy();
    const right = "what the key promises";
    const key = dataFile(right);
    put(`${OLD}${key}`, text("something else, longer").slice(0, right.length));
    await reach("migrating");
    w.later(ID, 3);
    const stopped = (await w.through(ID)).last;
    expect(stopped).toMatchObject({ status: 409, body: { key: `${OLD}${key}`, step: "copy" } });
    expect(stopped.body.error).toContain("does not pass by itself");
    expect(stopped.body.error).not.toContain("SHA256E");
    expect(at(`${NEW}${key}`)).toBeUndefined();
    put(`${OLD}${key}`, text(right));
    before = contents(OLD);
    await finish();
    expectMoved();
  });
});

describe("what arrives late", () => {
  const withLate = () => new Map([...before, [LATE, "arrived late"]]);

  test("during the first wait, and while it is copied: copied with the rest", async () => {
    legacy();
    await reach("migrating");
    put(`${OLD}${LATE}`, late);
    w.later(ID, 3);
    w.next("CopyObject", () => put(`${OLD}version/v0.2.0.json`, text("{ }")), 3);
    before = new Map([...contents(OLD), ["version/v0.2.0.json", "{ }"]]);
    expect(state((await w.through(ID)).last)).toBe("waiting");
    expect(contents(NEW)).toEqual(before);
    await finish();
    expectMoved();
  });

  test("after the row changed: copied before anything is deleted", async () => {
    legacy();
    await reach("prepublish");
    put(`${OLD}${LATE}`, late);
    put(`${OLD}version/v0.2.0.json`, text("{ }"));
    const all = contents(OLD);
    w.later(ID, 3);
    let there = 0;
    w.next("DeleteObject", () => {
      there = w.live(NEW).length;
    });
    expect(state((await w.through(ID)).last)).toBe("waiting");
    expect(there).toBe(all.size);
    await finish();
    expectMoved(all);
  });

  test("while old files are being deleted: copied, and then deleted", async () => {
    legacy();
    await reach("prepublish");
    w.later(ID, 3);
    // One where the deletes have not been yet, and one where they have.
    w.next("DeleteObject", () => put(`${OLD}zarr/zzz`, text("{ }")), 2);
    w.next("DeleteObject", () => put(`${OLD}archives/v9.9.9.zip`, text("z")), 9);
    await finish();
    expectMoved(new Map([...before, ["zarr/zzz", "{ }"]]));
  });

  test("after the old place was found empty: the entry stays, and it goes on from there", async () => {
    legacy();
    await reach("emptied");
    put(`${OLD}${LATE}`, late);
    w.later(ID, 8);
    expect((await w.move(ID)).body).toMatchObject({ state: "more", step: "clear" });
    expect(w.hasEntry(ID)).toBe(true);
    expect(w.s3.opCount("PutBucketPolicy")).toBe(0);
    expect(w.moveRecord(ID).emptied_at).toBeNull();
    await finish();
    expectMoved(withLate());
    expect(w.audits(ID).slice(3)).toEqual(["emptied", "reopened", "emptied", "entry_dropped"]);
  });

  test("in the moment the entry goes: it is put back at once, and the administrators are told", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    // From the write of the policy to the listing after it, that one file is open. Nothing can prevent that.
    w.mayBePublic(ID);
    w.next("PutBucketPolicy", () => put(`${OLD}${LATE}`, late));
    await withMailCapture(async (calls) => {
      expect((await w.move(ID)).body).toMatchObject({ state: "more", step: "clear" });
      const mails = sendsTo(calls, ADMIN_MAIL);
      expect(mails).toHaveLength(1);
      expect(JSON.stringify(mails)).toContain(`the old storage of ${ID} was open`);
      expect(JSON.stringify(mails)).not.toContain(sha256Key(late));
    });
    expect(w.hasEntry(ID)).toBe(true);
    expect(w.moveRecord(ID)).toMatchObject({ entry_dropped_at: null, emptied_at: null });
    await finish();
    expectMoved(withLate());
  });

  test("long after: the daily look finds it, closes the place, and the move goes on", async () => {
    legacy();
    await reach("done");
    w.mayBePublic(ID);
    put(`${OLD}${LATE}`, late);
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ looked: 1, reopened: 1, failed: 0 });
    expect(w.hasEntry(ID)).toBe(true);
    // Not twice for one file.
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ looked: 0, reopened: 0 });
    await finish();
    expectMoved(withLate());
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ looked: 1, reopened: 0 });
  });

  test("a file that differs from a newer one, or was deleted at the new place, waits for a person", async () => {
    legacy();
    await reach("prepublish");
    // An older session's manifest after the dataset wrote its own; and one an administrator deleted since.
    put(`${NEW}version/v0.2.0.json`, text("the dataset's own"));
    put(`${OLD}version/v0.2.0.json`, text("a late one"));
    w.s3.putDeleteMarker(BUCKET, `${NEW}qa/report.html`);
    w.later(ID, 3);
    const stopped = (await w.through(ID)).last;
    expect(stopped).toMatchObject({
      status: 409,
      body: {
        code: "migration_stopped",
        files: [
          { key: `${OLD}qa/report.html`, because: "missing" },
          { key: `${OLD}version/v0.2.0.json`, because: "differs" },
        ],
      },
    });
    expect(w.s3.opCount("DeleteObject")).toBe(0);
    expect(w.read(`${NEW}version/v0.2.0.json`)).toBe("the dataset's own");
    // Settled in the bucket, which is the answer.
    w.s3.putDeleteMarker(BUCKET, `${OLD}qa/report.html`);
    w.s3.putDeleteMarker(BUCKET, `${OLD}version/v0.2.0.json`);
    await finish();
    before.delete("qa/report.html");
    expectMoved(new Map([...before, ["version/v0.2.0.json", "the dataset's own"]]));
  });

  test("a data file at the new place that does not verify is not written over", async () => {
    legacy();
    await reach("prepublish");
    const worm = "objects/WORM-s9-m17--sub-01/eeg/notes.txt";
    put(`${NEW}${worm}`, text("rewritten"));
    w.later(ID, 3);
    w.date(`${OLD}${worm}`, Date.now());
    const stopped = (await w.through(ID)).last;
    expect(stopped.body.files).toEqual([{ key: `${OLD}${worm}`, because: "differs" }]);
    expect(w.read(`${NEW}${worm}`)).toBe("rewritten");
    expect(w.read(`${OLD}${worm}`)).toBe("no digest");
  });

  test("a name no request can carry is kept, and stops it", async () => {
    legacy();
    await reach("prepublish");
    const key = `${OLD}objects/URL--http&c%%x/../y`;
    put(key, text("x"));
    w.later(ID, 3);
    const stopped = (await w.through(ID)).last;
    expect(stopped.body.files).toEqual([{ key, because: "unaddressable" }]);
    expect(w.s3.opCount("DeleteObject")).toBe(0);
  });

  test("a folder nobody knows stops it, and is not deleted", async () => {
    legacy();
    await reach("prepublish");
    put(`${OLD}other/x`, text("x"));
    w.later(ID, 3);
    const stopped = (await w.through(ID)).last;
    expect(stopped).toMatchObject({ status: 409, body: { key: `${OLD}other/` } });
    expect(w.s3.opCount("DeleteObject")).toBe(0);
  });
});

describe("the entry in the bucket policy", () => {
  const others = () => {
    for (const id of ["nm000111", "nm000222"]) expect(w.hasEntry(id), id).toBe(true);
  };

  test.each(["migrating", "copying", "prepublish", "clearing", "emptied"] as const)(
    "every writer of the policy keeps it: at %s",
    async (point) => {
      legacy();
      await reach(point);
      // The administrator's rewrite after a change of tier, and another dataset made public and private again.
      w.db.run("UPDATE datasets SET license_tier = 'noderiv'");
      w.db.run(
        "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, license_tier) SELECT 'nm000333', 'x', owner_user_id, 'public', 'noderiv' FROM datasets LIMIT 1",
      );
      const writes = w.s3.opCount("PutBucketPolicy");
      expect((await w.call("POST", "/admin/storage/policy/rewrite", {})).status).toBe(200);
      expect(w.hasEntry(ID)).toBe(true);
      const [options, ctx] = [s3OptionsFromEnv(w.env()), policyWriteContext(w.env())];
      await markDatasetPublic(options, "nm000222", ctx);
      expect(w.hasEntry(ID)).toBe(true);
      await markDatasetPrivate(options, "nm000222", ctx);
      expect(w.hasEntry(ID)).toBe(true);
      expect(w.s3.opCount("PutBucketPolicy")).toBe(writes + 3);
      // Whoever asks for this one's to go is refused, until its old place is known to be empty.
      if (point !== "emptied") {
        await expect(markDatasetPublic(options, ID, ctx)).rejects.toThrow("stays");
        const drop = dropMovedEntries(options, ctx, [ID], {
          mayGrow: true,
          dryRun: false,
          beforeWrite: async () => {},
        });
        await expect(drop).rejects.toThrow("stays");
        expect(w.hasEntry(ID)).toBe(true);
      }
      others();
    },
  );

  test.each(["migrating", "copying", "prepublish", "clearing"] as const)(
    "a rewrite that loses it puts it back: at %s",
    async (point) => {
      legacy();
      await reach(point);
      // Another writer puts back a policy without it between the write and the read-back. For that moment
      // nothing can help; what counts is that the rewrite does not end like that.
      w.mayBePublic(ID);
      w.db.run(
        "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, license_tier) SELECT 'nm000333', 'x', owner_user_id, 'public', 'noderiv' FROM datasets LIMIT 1",
      );
      w.next("GetBucketPolicy", () => w.loseEntry(ID), 2);
      const writes = w.s3.opCount("PutBucketPolicy");
      const answer = await w.call("POST", "/admin/storage/policy/rewrite", {});
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(w.s3.opCount("PutBucketPolicy")).toBe(writes + 2);
      expect(w.hasEntry(ID)).toBe(true);
      others();
    },
  );

  test.each(["migrating", "prepublish", "clearing"] as const)(
    "one that was lost is put back by the daily look, and by the next call: at %s",
    async (point) => {
      legacy();
      await reach(point);
      w.mayBePublic(ID);
      w.loseEntry(ID);
      await withMailCapture(async (calls) => {
        expect(await lookAtMovedDatasets(w.env())).toMatchObject({ restored: 1, failed: 0 });
        expect(sendsTo(calls, ADMIN_MAIL)).toHaveLength(1);
      });
      expect(w.hasEntry(ID)).toBe(true);
      w.loseEntry(ID);
      w.later(ID, 3);
      await w.move(ID);
      expect(w.hasEntry(ID)).toBe(true);
      others();
    },
  );

  test("one that cannot be put back is an alarm of its own, on the same day too", async () => {
    legacy();
    await reach("prepublish");
    w.mayBePublic(ID);
    await withMailCapture(async (calls) => {
      w.loseEntry(ID);
      await lookAtMovedDatasets(w.env());
      w.loseEntry(ID);
      w.s3.inject("PutBucketPolicy", { status: 403, code: "AccessDenied" });
      expect(await lookAtMovedDatasets(w.env())).toMatchObject({ restored: 0, failed: 1 });
      const mails = sendsTo(calls, ADMIN_MAIL);
      expect(mails).toHaveLength(2);
      expect(JSON.stringify(mails[1])).toContain("may be readable by anyone");
    });
  });

  /** Answer the Worker's listings of the old place with `answer`, but those it makes while going through it. */
  async function whileListingsFail(answer: () => Response, work: () => Promise<void>) {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const asked = new URL(input instanceof Request ? input.url : String(input)).searchParams;
      return asked.get("prefix") === OLD && asked.get("max-keys") === "1"
        ? answer()
        : real(input, init);
    }) as typeof fetch;
    await work();
    globalThis.fetch = real;
  }
  test.each<[string, () => Response]>([
    ["a refusal", () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })],
    ["a server's error", () => new Response("", { status: 500 })],
    ["an answer that is no listing", () => new Response("<html></html>")],
  ])("a listing that fails is not an empty one: %s", async (_name, answer) => {
    legacy();
    await reach("clearing");
    await whileListingsFail(answer, async () => {
      expect((await w.through(ID)).last.status).toBe(500);
    });
    expect(w.moveRecord(ID)).toMatchObject({ emptied_at: null, entry_dropped_at: null });
    expect(state((await w.through(ID)).last)).toBe("waiting");
    w.later(ID, 8);
    await whileListingsFail(answer, async () => {
      expect((await w.move(ID)).status).toBe(500);
    });
    expect(w.hasEntry(ID)).toBe(true);
    expect(w.s3.opCount("PutBucketPolicy")).toBe(0);
    expect(w.moveRecord(ID).entry_dropped_at).toBeNull();
    await finish();
    expectMoved();
  });

  test("it does not go before seven hours, however empty the place is", async () => {
    legacy();
    await reach("emptied");
    const movedAgo = (minutes: number) =>
      w.db.run(
        `UPDATE dataset_migrations SET migrated_at = datetime('now', '-${minutes} minutes')`,
      );
    movedAgo(419);
    expect(state(await w.move(ID))).toBe("waiting");
    expect(w.hasEntry(ID)).toBe(true);
    movedAgo(421);
    expect(state(await w.move(ID))).toBe("done");
  });

  describe("inside a wildcard", () => {
    const TEN = Array.from({ length: 10 }, (_, i) => `nm09870${i}`);
    beforeEach(() => {
      for (const id of TEN) w.legacy(id, { [DATA]: text("a recording") });
      before = contents(OLD);
      expect(w.s3.bucketPolicy()).toContain("/nm09870?/*");
    });

    test("alone it would make the policy larger, so it stays, and does no harm", async () => {
      const policy = w.s3.bucketPolicy();
      const answer = await w.drive(ID, (a) => state(a) === "entry_waits");
      expect(answer.body.message).toContain("wildcard");
      expect(w.s3.bucketPolicy()).toBe(policy);
      expect(w.live(OLD)).toEqual([]);
      expect(contents(NEW)).toEqual(before);
      expect(w.moveRecord(ID).entry_dropped_at).toBeNull();
      expect(w.moveRecord(ID).emptied_at).toBeTruthy();
      // The rest of the decade is not ready.
      expect(state(await w.move(ID, { action: "drop_entries" }))).toBe("entry_waits");
      expect(w.s3.bucketPolicy()).toBe(policy);
    });

    test("the whole decade goes in one write, and not while one of them has files again", async () => {
      for (const id of TEN) await w.drive(id, (a) => state(a) === "entry_waits");
      w.db.run("UPDATE dataset_migrations SET migrated_at = datetime('now', '-8 hours')");
      const url = `/admin/storage/migrations/${ID}`;
      const dry = await w.call("POST", url, { action: "drop_entries" });
      expect(dry.body).toMatchObject({ state: "ready", executed: false });
      for (const id of TEN) expect(dry.body.message).toContain(id);
      expect(w.s3.opCount("PutBucketPolicy")).toBe(0);

      put(`nm098707/${LATE_KEY}`, text("late"));
      const held = await w.move(ID, { action: "drop_entries" });
      expect(held.body).toMatchObject({ state: "more", step: "clear" });
      expect(held.body.message).toContain("nm098707");
      expect(w.s3.opCount("PutBucketPolicy")).toBe(0);
      await w.drive("nm098707", (a) => state(a) === "entry_waits");

      const gone = await w.move(ID, { action: "drop_entries" });
      expect(gone.body, JSON.stringify(gone.body)).toMatchObject({ state: "done" });
      expect(w.s3.opCount("PutBucketPolicy")).toBe(1);
      for (const id of TEN) {
        expect(w.hasEntry(id), id).toBe(false);
        expect(w.moveRecord(id).entry_dropped_at).toBeTruthy();
        expect(w.audits(id).at(-1)).toBe("entry_dropped");
      }
      others();
    });
  });
  const LATE_KEY = dataFile("late");

  test("--drop-entries is for a dataset that is done but for its entry", async () => {
    legacy();
    await reach("migrating");
    expect((await w.move(ID, { action: "drop_entries" })).body.code).toBe("not_ready");
    w.later(ID, 3);
    await w.through(ID);
    expect((await w.move(ID, { action: "drop_entries" })).body.code).toBe("not_ready");
    expect(w.hasEntry(ID)).toBe(true);
  });
});

describe("the delete of old files", () => {
  async function deleteAll() {
    const io = { options: s3OptionsFromEnv(w.env()), onRequest: () => {} };
    const { objects } = await listObjectsAfter(io, OLD, null);
    const place = { db: w.env().DB, io, pat: "standin" };
    const verdicts = await deleteOldFiles(place, ID, objects, null, atMostAtOnce(3));
    return new Map(objects.map((o, i) => [o.key.slice(OLD.length), verdicts[i]]));
  }
  async function moved(files = FILES): Promise<void> {
    legacy(files);
    await reach("prepublish");
    w.later(ID, 3);
  }

  test("of nothing but what the new place answers for", async () => {
    await moved();
    const hour = Date.now() + 3_600_000;
    const other = dataFile("another");
    w.s3.putDeleteMarker(BUCKET, `${NEW}${DATA}`); // no counterpart
    put(`${NEW}${other}`, text("anothre")); // the same size, other bytes
    put(`${NEW}version/v0.1.0.json`, text('{"b":1}'));
    w.date(`${OLD}version/v0.1.0.json`, hour); // the old one is the newer
    const report = `${OLD}qa/report.html`;
    w.s3.setLock(BUCKET, report, at(report)?.versionId as string, "GOVERNANCE", new Date(hour));
    const kept = [...(await deleteAll())].filter(([, verdict]) => verdict !== "deleted");
    expect(new Map(kept)).toEqual(
      new Map([
        [DATA, "missing"],
        [other, "differs"],
        ["version/v0.1.0.json", "differs"],
        ["qa/report.html", "locked"],
      ]),
    );
    expect(w.live(OLD).sort()).toEqual(kept.map(([path]) => `${OLD}${path}`).sort());
  });

  test("a file rewritten at the new place since counts for the old one, whatever it holds", async () => {
    await moved();
    put(`${NEW}version/v0.1.0.json`, text("made anew"));
    expect(new Set((await deleteAll()).values())).toEqual(new Set(["deleted"]));
    expect(w.read(`${NEW}version/v0.1.0.json`)).toBe("made anew");
  });

  test.each<[string, string]>([
    ["the row says public", "UPDATE datasets SET storage_location = 'public'"],
    ["the row says migrating", "UPDATE datasets SET storage_location = 'migrating'"],
    ["it is being published", "UPDATE datasets SET storage_location = 'promoting'"],
    ["it is being taken back", "UPDATE datasets SET storage_location = 'returning'"],
    ["no record", "DELETE FROM dataset_migrations"],
    ["not moved yet", "UPDATE dataset_migrations SET migrated_at = NULL"],
    ["old sessions", "UPDATE dataset_migrations SET migrated_at = datetime('now', '-129 minutes')"],
    ["a move that is over", "UPDATE dataset_migrations SET entry_dropped_at = datetime('now')"],
    ["a rollback", "UPDATE dataset_migrations SET rollback_at = datetime('now')"],
    ["rolled back", "UPDATE dataset_migrations SET rolled_back_at = datetime('now')"],
    ["public", "UPDATE datasets SET visibility = 'public'"],
    ["published once", "UPDATE datasets SET first_published_at = datetime('now')"],
    ["a DOI", "UPDATE datasets SET concept_doi = '10.82901/nemar.x'"],
    [
      "promoted once",
      `INSERT INTO dataset_promotions (dataset_id, run_id, started_at) VALUES ('${ID}', 'x', datetime('now'))`,
    ],
  ])("nothing goes: %s", async (_name, sql) => {
    await moved();
    w.db.run(sql);
    await expect(deleteAll()).rejects.toBeInstanceOf(OldFilesStay);
    expect(w.s3.opCount("DeleteObject")).toBe(0);
  });

  test("the conditions are asked again for each group", async () => {
    await moved(many(60));
    // Published by somebody, in the middle: the second group does not go.
    w.next("DeleteObject", () => {
      w.db.run("UPDATE datasets SET first_published_at = datetime('now')");
    });
    const stopped = (await w.through(ID)).last;
    expect(stopped).toMatchObject({ status: 409, body: { step: "clear" } });
    expect(stopped.body.error).toContain("it was published");
    expect(w.s3.opCount("DeleteObject")).toBe(50);
    expect(w.live(OLD).length).toBeGreaterThan(10);
  });

  test("a clone that named the old place again: recorded once more, before anything goes", async () => {
    await moved();
    const later = Math.floor(Date.now() / 1000) + 600;
    w.pushRemoteLine(ID, w.stagedLine(ID, later).replace(NEW, OLD));
    expect(recorded()).toBe(`${OLD}objects/`);
    expect((await w.move(ID)).body).toMatchObject({ state: "more", step: "clear" });
    expect(w.s3.opCount("DeleteObject")).toBe(0);
    expect(recorded()).toBe(`${NEW}objects/`);
    await finish();
    expectMoved();
  });

  test("GitHub is asked once a call, however many groups go, and again at the beginning of the next", async () => {
    await moved(many(400));
    w.limits = { requests: 450 };
    const asked = () => w.git.log.filter((line) => line.endsWith("/contents/remote.log")).length;
    const deleted = () => w.s3.opCount("DeleteObject");
    // One that does not come to the end: there GitHub is asked once more.
    const call = async () => {
      const was = { asked: asked(), deleted: deleted() };
      const answer = await w.move(ID);
      expect(answer.body, JSON.stringify(answer.body)).toMatchObject({
        state: "more",
        step: "clear",
      });
      return { asked: asked() - was.asked, deleted: deleted() - was.deleted };
    };
    let first = await call();
    while (first.deleted === 0) first = await call();
    expect(first.deleted).toBeGreaterThanOrEqual(100);
    expect(first.asked).toBe(1);
    expect(w.live(OLD).length).toBeGreaterThan(50);

    const later = Math.floor(Date.now() / 1000) + 600;
    w.pushRemoteLine(ID, w.stagedLine(ID, later).replace(NEW, OLD));
    expect((await call()).deleted).toBe(0);
    expect(recorded()).toBe(`${NEW}objects/`);
    const next = await call();
    expect(next).toMatchObject({ asked: 1 });
    expect(next.deleted).toBeGreaterThan(0);
    await finish();
    expectMoved();
  }, 120_000);

  test("the job that deletes staged copies does not touch the dataset", async () => {
    legacy();
    await reach("done");
    w.later(ID, 24 * 30);
    const result = await cleanStagedCopies(w.env({ PREPUBLISH_CLEANUP_ENABLED: "1" }));
    expect(result).toMatchObject({ files: 0, failed: 0 });
    expectMoved();
  });
});

describe("taken back", () => {
  const rollback = async () => (await w.through(ID, { action: "rollback" })).last;

  test.each(["migrating", "copying"] as const)(
    "at %s: the row and the branch go back",
    async (p) => {
      legacy();
      await reach(p);
      expect((await rollback()).body).toMatchObject({ state: "done", step: "over" });
      expectBack();
      expect(w.live(OLD)).toContain(`${OLD}${ZIPS[0]}`);
      expect(w.s3.opCount("DeleteObject")).toBe(0);
      expect(w.audits(ID)).toEqual(["begun", "rolled_back"]);
      // And it can be moved again: what was copied is not in the way.
      await finish();
      expectMoved();
    },
  );

  test("a file named after that by a call that was cut off is forgotten when the next move begins", async () => {
    legacy();
    await reach("migrating");
    expect(state(await rollback())).toBe("done");
    const env = w.env();
    const count = () => w.db.query("SELECT COUNT(*) AS n FROM dataset_migration_copies").get();
    await copiesOf(env.DB, ID).remember([{ name: "a", etag: "1" }]);
    expect(count()).toEqual({ n: 1 });
    expect(await beginMove(env.DB, { userId: null }, ID, null)).toBe(true);
    expect(count()).toEqual({ n: 0 });
    expect(w.audits(ID)).toEqual(["begun", "rolled_back", "begun"]);
    // Of the move under way nothing is forgotten by a beginning that is refused.
    await copiesOf(env.DB, ID).remember([{ name: "a", etag: "1" }]);
    expect(await beginMove(env.DB, { userId: null }, ID, null)).toBe(false);
    expect(count()).toEqual({ n: 1 });
  });

  test("after the branch had the new place, and before the row had", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    failRow("datasets", "NEW.storage_location = 'prepublish'");
    expect((await w.move(ID)).status).toBe(500);
    // The branch had it for a moment, and names what the row names again.
    expect(w.recordedLog(ID)).toContain(`fileprefix=${NEW}objects/`);
    expect(recorded()).toBe(`${OLD}objects/`);
    mend();
    expect(state(await rollback())).toBe("done");
    expectBack();
  });

  test.each(["prepublish", "clearing", "emptied", "done"] as const)(
    "at %s: private first, then closed, then copied back with what was added since",
    async (point) => {
      legacy();
      await reach(point);
      put(`${NEW}${dataFile("added since")}`, text("added since"));
      put(`${NEW}version/v0.1.0.json`, text("made anew"));
      const now = contents(NEW);
      const copies = w.s3.opCount("CopyObject");

      const closed = await w.move(ID, { action: "rollback" });
      expect(closed.body, JSON.stringify(closed.body)).toMatchObject({
        state: "waiting",
        step: "return",
      });
      expect(w.where(ID).storage_location).toBe("returning");
      expect(w.hasEntry(ID)).toBe(true);
      expect(w.live(`${OLD}access-probe.txt`)).toEqual([]);
      // Not before the sessions for the new place are over, and the move itself does not go on.
      expect(state(await w.move(ID, { action: "rollback" }))).toBe("waiting");
      expect((await w.move(ID)).body.code).toBe("being_taken_back");
      expect(w.s3.opCount("CopyObject")).toBe(copies);

      w.later(ID, 2.2);
      const last = await rollback();
      expect(last.body, JSON.stringify(last.body)).toMatchObject({ state: "done" });
      expectBack(now);
      // The copy stays for a person.
      expect(contents(NEW)).toEqual(now);
      expect(w.audits(ID).slice(-3)).toEqual(["rollback_begun", "returning", "rolled_back"]);
    },
  );

  test("nothing is copied while the entry cannot be written, and the record asks for it", async () => {
    legacy();
    await reach("done");
    w.s3.inject("PutBucketPolicy", { status: 403, code: "AccessDenied" });
    expect((await w.move(ID, { action: "rollback" })).status).toBe(500);
    expect(w.hasEntry(ID)).toBe(false);
    expect(w.moveRecord(ID)).toMatchObject({ entry_dropped_at: null, returning_at: null });
    expect(w.where(ID).storage_location).toBe("prepublish");
    expect(w.live(OLD)).toEqual([]);
    // Nobody can publish it now.
    w.screensClean(ID);
    const approve = await w.call("POST", `/admin/publish/${ID}/approve`, { skip_ci_check: true });
    expect(approve.body.code).toBe("migration_running");
    mend();
    expect(state(await rollback())).toBe("waiting");
    w.later(ID, 3);
    expect(state(await rollback())).toBe("done");
    expectBack();
  });

  test("a stranger who can read the old place all the same stops it before anything is copied", async () => {
    legacy();
    await reach("emptied");
    w.mayBePublic(ID);
    // Another statement of the policy lets everyone read, whatever the entry says.
    const policy = w.policy();
    policy.Statement.push({
      Sid: "Other",
      Effect: "Allow",
      Principal: "*",
      Action: "s3:GetObject",
      NotResource: `arn:aws:s3:::${BUCKET}/staging/*`,
    });
    w.s3.setBucketPolicy(policy);
    expect(await w.move(ID, { action: "rollback" })).toMatchObject({
      status: 409,
      body: { code: "migration_stopped" },
    });
    expect(w.where(ID).storage_location).toBe("prepublish");
    expect(w.live(OLD)).toEqual([]);
  });

  test("a policy without room refuses it, and nothing is changed", async () => {
    legacy();
    await reach("done");
    let policy = w.policy();
    // Every second id, so that none of them is compacted.
    for (let i = 100_000; ; i += 2) {
      const next = addPrivateDataset(policy, BUCKET, `on${i}`);
      if (policyByteSize(next) > MAX_BUCKET_POLICY_BYTES) break;
      policy = next;
    }
    w.s3.setBucketPolicy(policy);
    const record = w.moveRecord(ID);
    const answer = await w.move(ID, { action: "rollback" });
    expect(answer.status).toBe(409);
    expect(answer.body.error).toContain("Bucket policy full");
    expect(w.moveRecord(ID).entry_dropped_at).toBe(record.entry_dropped_at as string);
    expect(w.moveRecord(ID).rollback_at).toBeNull();
    expect(w.live(OLD)).toEqual([]);
  });

  test("an entry lost before it is copied back is there again before the first file", async () => {
    legacy();
    await reach("done");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    w.loseEntry(ID);
    const order: string[] = [];
    w.next("PutBucketPolicy", () => order.push("entry"));
    w.next("CopyObject", () => order.push("copy"));
    expect(state(await rollback())).toBe("done");
    expect(order).toEqual(["entry", "copy"]);
    expectBack();
  });

  test.each<[string, () => void]>([
    ["a copy", () => fail("CopyObject", 2)],
    ["a listing", () => fail("ListObjectsV2", 4)],
    ["the row", () => failRow("datasets", "NEW.storage_location = 'public'")],
  ])("cut off at %s, it goes on", async (_name, cut) => {
    legacy();
    await reach("done");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    cut();
    expect((await rollback()).status).toBe(500);
    expect(w.where(ID).storage_location).toBe("returning");
    expect(contents(NEW)).toEqual(before);
    mend();
    expect(state(await rollback())).toBe("done");
    expectBack();
  });

  test("there is nothing to take back of a dataset that is not on its way", async () => {
    legacy();
    const code = async () => (await w.move(ID, { action: "rollback" })).body.code;
    expect(await code()).toBe("nothing_to_take_back");
    w.db.run("UPDATE datasets SET storage_location = 'prepublish'");
    expect(await code()).toBe("nothing_to_move");
    w.db.run("UPDATE datasets SET storage_location = 'promoting'");
    expect(await code()).toBe("being_published");
  });
});

describe("moved, and then published", () => {
  async function approveThrough(): Promise<Answer> {
    w.screensClean(ID);
    let token: string | undefined;
    for (let i = 0; i < 30; i++) {
      const answer = await w.call("POST", `/admin/publish/${ID}/approve`, {
        resume: true,
        skip_ci_check: true,
        s3_promote_continuation_token: token,
      });
      if (!answer.body.hasMore) return answer;
      token = answer.body.s3_promote_continuation_token as string;
    }
    throw new Error("the approval did not end");
  }
  const promote = (onStart: () => Promise<void>) =>
    promoteForApproval({
      env: w.env(),
      datasetId: ID,
      repoName: ID,
      pat: "standin",
      approverId: 1,
      requestId: 0,
      continuation: undefined,
      onStart,
    });

  test.each(["migrating", "prepublish", "clearing"] as const)(
    "not while old private files are at its public place: at %s",
    async (point) => {
      legacy();
      await reach(point);
      const location = w.where(ID).storage_location;
      const answer = await approveThrough();
      expect(answer).toMatchObject({ status: 409, body: { code: "migration_running" } });
      // The promotion itself refuses as well, for a caller that did not ask.
      const outcome = await promote(async () => {
        throw new Error("it began");
      });
      expect(outcome).toMatchObject({ kind: "refused", code: "migration_running" });
      expect(w.where(ID)).toEqual({ storage_location: location, visibility: "private" });
      expect(w.hasEntry(ID)).toBe(true);
    },
  );

  test.each<[string, string]>([
    [
      "the old place was found occupied",
      "UPDATE dataset_migrations SET entry_dropped_at = NULL, emptied_at = NULL",
    ],
    [
      "a call of the move is at work",
      "UPDATE dataset_migrations SET lease = 'x', lease_until = datetime('now', '+5 minutes')",
    ],
  ])("the statement that begins a promotion asks again: %s", async (_name, sql) => {
    legacy();
    await reach("done");
    // `onStart` runs when every question was answered, right before the row changes.
    await expect(
      promote(async () => {
        w.db.run(sql);
      }),
    ).rejects.toThrow("did not begin");
    expect(w.where(ID)).toEqual({ storage_location: "prepublish", visibility: "private" });
    expect(w.live(OLD)).toEqual([]);
  });

  test.each([false, true])("like any staged one; its entry left behind: %p", async (left) => {
    if (left) {
      for (const i of [0, 2, 3, 4, 5, 6, 7, 8, 9]) w.legacy(`nm09870${i}`, {});
    }
    legacy();
    if (left) await w.drive(ID, (a) => state(a) === "entry_waits");
    else await reach("done");
    expect(w.hasEntry(ID)).toBe(left);
    w.mayBePublic(ID);
    const answer = await approveThrough();
    expect(answer.body.steps_completed, JSON.stringify(answer.body)).toEqual(
      expect.arrayContaining(["s3_promote", "s3_public_read"]),
    );
    expect(w.where(ID).storage_location).toBe("public");
    expect(contents(OLD)).toEqual(before);
    expect(w.hasEntry(ID)).toBe(false);
    // Its tier keeps the derivatives private.
    expect(isDerivativesPrivate(w.policy(), BUCKET, ID)).toBe(true);
    if (left) for (const id of ["nm098700", "nm098709"]) expect(w.hasEntry(id), id).toBe(true);
    // The daily look has nothing to do with it any more, and it is not moved again.
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ reopened: 0, restored: 0 });
    expect(w.hasEntry(ID)).toBe(false);
    expect((await w.move(ID)).status).toBe(409);
    expect((await w.move(ID, { action: "rollback" })).status).toBe(409);
  });
});

describe("the list", () => {
  const list = async () =>
    (await w.call("GET", "/admin/storage/migrations")).body.datasets as Array<
      Record<string, unknown>
    >;

  test("names each private dataset that is not there yet, its entry, and why it cannot move", async () => {
    legacy(FILES, { file_size: 1234, total_files: 9 });
    w.legacy("nm098702", {}, { first_published_at: "2026-01-01" });
    w.db.run(
      "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, storage_location) SELECT 'nm098703', 'new', owner_user_id, 'private', 'prepublish' FROM datasets LIMIT 1",
    );
    const rows = await list();
    expect(rows.map((r) => r.dataset_id)).toEqual([ID, "nm098702"]);
    expect(rows[0]).toEqual({
      dataset_id: ID,
      location: "public",
      step: "public",
      bytes: 1234,
      files: 9,
      entry: ID,
      request: "requested",
      blocked: null,
      stopped: null,
    });
    expect(rows[1]?.blocked).toContain("published before");
    const steps: unknown[] = [];
    const step = async () => (await list()).find((r) => r.dataset_id === ID)?.step;
    for (let i = 0; i < 4; i++) {
      await w.through(ID);
      steps.push(await step());
      w.later(ID, 8);
    }
    expect(steps).toEqual(["copy", "clear", undefined, undefined]);
  });
});

test("a dataset that is deleted on its way: both places and its record go, and its entry stays", async () => {
  // An id the test environment may delete.
  const id = "xx098701";
  w.legacy(id, { [DATA]: text("a recording") });
  await w.through(id);
  w.later(id, 3);
  await w.through(id);
  expect(w.where(id).storage_location).toBe("prepublish");
  const copies = () => w.db.query("SELECT dataset_id FROM dataset_migration_copies").all();
  await copiesOf(w.env().DB, id).remember([{ name: "a", etag: "1" }]);
  w.db.run("INSERT INTO dataset_migration_copies VALUES ('of another', 'a', '1', 'xx098702')");
  const forgetting: string[] = [];
  const watched = interceptingD1(
    w.env().DB,
    () => {},
    (batch) => {
      forgetting.push(
        ...batch
          .map(({ sql }) => sql)
          .filter((sql) => sql.includes("FROM dataset_migration_copies")),
      );
    },
  );
  const result = await deleteDatasetCascade(watched, w.env(), id);
  expect(result.steps.d1).toMatchObject({ success: true });
  expect(copies()).toEqual([{ dataset_id: "xx098702" }]);
  // By the run, never through the whole table: D1 bills the rows read.
  expect(forgetting).toHaveLength(1);
  expect(w.db.query(`EXPLAIN QUERY PLAN ${forgetting[0]}`).all()).toContainEqual(
    expect.objectContaining({
      detail: "SEARCH dataset_migration_copies USING PRIMARY KEY (run_id=?)",
    }),
  );
  expect([...w.live(`${id}/`), ...w.live(`prepublish/${id}/`)]).toEqual([]);
  expect(w.moveRecord(id)).toBeNull();
  expect(w.hasEntry(id)).toBe(true);
  expect(result.warnings.join(" ")).toContain("stays");
});

describe("the daily look", () => {
  test.each(["test", "development", "staging", "", "Production", undefined])(
    "in %p it does nothing",
    async (ENVIRONMENT) => {
      legacy();
      await reach("migrating");
      const requests = w.s3.log.length;
      const result = await runMovedDatasetsLook(w.env({ ENVIRONMENT } as never));
      expect(result).toMatchObject({ skipped: true, looked: 0 });
      expect(w.s3.log.length).toBe(requests);
    },
  );

  const idOf = (n: number) => `nm${String(50_000 + n).padStart(6, "0")}`;

  test("every moved dataset is looked at every day, however many there are", async () => {
    put("prepublish/access-probe.txt", text("probe"));
    const all = Array.from({ length: 1200 }, (_, i) => idOf(i));
    w.db.transaction(() => all.forEach(movedRow))();
    // The folders of others, so that the list takes more than one page of 1,000 whatever the moved ones left.
    for (let n = 0; n < 1100; n++)
      put(`on${String(n).padStart(6, "0")}/version/a.json`, text("{}"));
    // One in each place of the list: the first, the 201st, one after the first thousand, the last.
    const arrived = [0, 200, 1050, 1199].map((n) => all[n] as string);
    for (const id of arrived) put(`${id}/${LATE}`, late);
    const lists = w.s3.opCount("ListObjectsV2");
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({
      looked: 1200,
      reopened: arrived.length,
      failed: 0,
    });
    // Two pages of folders, and one listing for each that was found.
    expect(w.s3.opCount("ListObjectsV2") - lists).toBe(2 + arrived.length);
    for (const id of arrived) {
      expect(w.hasEntry(id), id).toBe(true);
      expect(w.moveRecord(id).emptied_at, id).toBeNull();
    }
    expect(w.moveRecord(all[1] as string).emptied_at).toBeTruthy();
  });

  test("while nothing was ever moved, it asks S3 for nothing and cannot fail on it", async () => {
    legacy();
    fail("ListObjectsV2", 0);
    const requests = w.s3.log.length;
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ looked: 0, failed: 0, unread: 0 });
    expect(w.s3.log.length).toBe(requests);
  });

  test("a folder with old versions and delete markers alone is not one where something is stored", async () => {
    legacy();
    await reach("done");
    expect(w.s3.versions(BUCKET, `${OLD}${DATA}`).length).toBeGreaterThan(1);
    const folders = await listTopFolders({
      options: s3OptionsFromEnv(w.env()),
      onRequest: () => {},
    });
    expect([...folders].sort()).toEqual(["prepublish/"]);
  });

  test.each<[string, () => void, RegExp]>([
    ["the first page", () => fail("ListObjectsV2", 0), /HTTP 403/],
    ["the second page", () => fail("ListObjectsV2", 1), /HTTP 403/],
    [
      "a page that says there is more and not where",
      () => cutAnswer(/<NextCont.*?Token>/g),
      /more/,
    ],
    ["an answer that was cut off", () => cutAnswer(/<\/ListBucketResult>/), /HTTP 200/],
    [
      "a page that does not say whether it is the last",
      () => cutAnswer(/<IsTr.*?ated>/),
      /HTTP 200/,
    ],
    [
      "a listing of something else",
      () => cutAnswer(/<CommonPrefixes>.*<\/Common[^>]*>/),
      /believed/,
    ],
  ])("a list that is not complete fails the job: %s", async (_name, breakIt, words) => {
    legacy();
    await reach("done");
    w.s3.setPageSize(1);
    put("nm000111/version/a.json", text("{}"));
    breakIt();
    await expect(lookAtMovedDatasets(w.env())).rejects.toThrow(words);
  });
  /** Every listing of the bucket's folders is answered without what matches. */
  function cutAnswer(what: RegExp): void {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await real(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.searchParams.get("delimiter") !== "/" || url.searchParams.get("prefix") !== "") {
        return response;
      }
      return new Response((await response.text()).replace(what, ""), { status: response.status });
    }) as typeof fetch;
  }

  test("one that cannot be looked at is a failure, and the others are looked at", async () => {
    put("prepublish/access-probe.txt", text("probe"));
    for (const n of [1, 2]) {
      movedRow(idOf(n));
      put(`${idOf(n)}/${LATE}`, late);
    }
    w.s3.inject("ListObjectsV2", { status: 403, code: "AccessDenied", after: 1, times: 1 });
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ looked: 2, failed: 1, reopened: 1 });
    expect(w.hasEntry(idOf(2))).toBe(true);
  });

  test("a clone that named the old place again after the move: told once a day, corrected by the command", async () => {
    legacy();
    await reach("done");
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ misplaced: 0, failed: 0 });
    w.pushRemoteLine(ID, w.stagedLine(ID, Math.floor(Date.now() / 1000) + 600).replace(NEW, OLD));
    await withMailCapture(async (calls) => {
      for (let day = 0; day < 2; day++) {
        expect(await lookAtMovedDatasets(w.env())).toMatchObject({ misplaced: 1, failed: 0 });
      }
      const mails = sendsTo(calls, ADMIN_MAIL);
      expect(mails).toHaveLength(1);
      expect(JSON.stringify(mails)).toContain(`git-annex branch of ${ID} names its old storage`);
    });
    expect(recorded()).toBe(`${OLD}objects/`);
    const dry = await w.move(ID, { execute: false });
    expect(dry.body).toMatchObject({ state: "ready", step: "record" });
    expect(recorded()).toBe(`${OLD}objects/`);
    const done = await w.move(ID);
    expect(done.body).toMatchObject({ state: "done", step: "over" });
    expect(done.body.message).toContain("recorded there once more");
    expectMoved();
    expect((await w.move(ID)).body.message).not.toContain("once more");
  });

  test("no more than 25 branches a day, and each in its turn", async () => {
    legacy();
    await reach("done");
    // None of the others has a repository, so each is a failure and still has had its turn.
    for (let n = 0; n < 30; n++) movedRow(idOf(n));
    w.db.run("UPDATE dataset_migrations SET entry_dropped_at = '2026-01-02'");
    const seen = () =>
      w.db
        .query("SELECT COUNT(*) AS n FROM dataset_migrations WHERE branch_looked_at IS NOT NULL")
        .get();
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ unread: 25, failed: 0 });
    expect(seen()).toEqual({ n: 25 });
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ unread: 24, failed: 0 });
    expect(seen()).toEqual({ n: 31 });
  });

  test("a branch that cannot be read is not said to be an open file, and hides none", async () => {
    legacy();
    await reach("done");
    w.annexBranchAway = true;
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ unread: 1, failed: 0 });
    const end = (result: Pick<MovedLookResult, "failed" | "unread">) => lookProblem(result);
    expect(end({ failed: 0, unread: 0 })).toBeNull();
    expect(end({ failed: 0, unread: 1 })).toMatchObject({ name: "BranchesNotRead" });
    expect(end({ failed: 0, unread: 1 })?.message).toContain("opens no file");
    // A file that arrived, in the same run, behind a listing that fails.
    movedRow(idOf(1));
    put(`${idOf(1)}/${LATE}`, late);
    w.s3.inject("ListObjectsV2", { status: 403, code: "AccessDenied", after: 1, times: 1 });
    const both = await lookAtMovedDatasets(w.env());
    expect(both).toMatchObject({ failed: 1, unread: 1 });
    expect(end(both)).toMatchObject({ name: "MovedDatasetsNotSeen" });
    expect(end(both)?.message).toContain("may have open files");
    // Nor does it when the branches cannot be asked for at all.
    w.db.run("UPDATE dataset_migrations SET emptied_at = '2026-01-01'");
    failRow("dataset_migrations", "NEW.branch_looked_at IS NOT NULL");
    w.s3.inject("ListObjectsV2", { status: 403, code: "AccessDenied", after: 1, times: 1 });
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ failed: 1, unread: 1 });
  });

  test("a call that was cut off holds its lease: the entry is put back all the same, and it is told", async () => {
    legacy();
    await reach("done");
    w.mayBePublic(ID);
    put(`${OLD}${LATE}`, late);
    w.db.run(
      "UPDATE dataset_migrations SET lease = 'dead', lease_until = datetime('now', '+10 minutes')",
    );
    await withMailCapture(async (calls) => {
      expect(await lookAtMovedDatasets(w.env())).toMatchObject({ reopened: 0, failed: 1 });
      const mails = sendsTo(calls, ADMIN_MAIL);
      expect(mails).toHaveLength(1);
      expect(JSON.stringify(mails)).toContain(`the old storage of ${ID} was open`);
    });
    expect(w.hasEntry(ID)).toBe(true);
    // The record is that call's until its lease ends.
    expect(w.moveRecord(ID)).toMatchObject({ lease: "dead" });
    expect(w.moveRecord(ID).entry_dropped_at).toBeTruthy();
    outlast();
    expect(await lookAtMovedDatasets(w.env())).toMatchObject({ reopened: 1, failed: 0 });
    await finish();
    expectMoved(new Map([...before, [LATE, "arrived late"]]));
  });
});

/** Do `act`, and `work` to its end right before the nth request that `match` names leaves, which waits for it. */
async function during<T>(
  match: (method: string, url: URL) => boolean,
  work: () => unknown,
  act: () => Promise<T>,
  nth = 1,
): Promise<T> {
  const real = globalThis.fetch;
  let seen = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = input instanceof Request ? input.method : (init?.method ?? "GET");
    if (match(method, url) && ++seen === nth) {
      const ours = globalThis.fetch;
      globalThis.fetch = real;
      try {
        await work();
      } finally {
        globalThis.fetch = ours;
      }
    }
    return real(input, init);
  }) as typeof fetch;
  try {
    return await act();
  } finally {
    globalThis.fetch = real;
    expect(seen).toBeGreaterThanOrEqual(nth);
  }
}
const writesPolicy = (method: string, url: URL) => method === "PUT" && url.search === "?policy";
/** The call that works on it was slower than its lease. */
const outlast = () =>
  w.db.run("UPDATE dataset_migrations SET lease_until = datetime('now', '-1 seconds')");

describe("a file that arrives while the entry goes", () => {
  const LATE_FILE = dataFile("late");
  const expectClosed = (id: string) => {
    expect(w.hasEntry(id), id).toBe(true);
    expect(w.moveRecord(id), id).toMatchObject({ emptied_at: null, entry_dropped_at: null });
  };

  test("the daily look opened the record and saw the entry, and the policy was written without it after that", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    w.mayBePublic(ID);
    await withMailCapture(async (calls) => {
      const answer = await during(
        writesPolicy,
        async () => {
          outlast();
          put(`${OLD}${LATE_FILE}`, text("late"));
          const look = await lookAtMovedDatasets(w.env());
          expect(look).toMatchObject({ reopened: 1, restored: 0, failed: 0 });
          expect(sendsTo(calls, ADMIN_MAIL)).toHaveLength(0);
        },
        () => w.move(ID),
      );
      expect(answer.body, JSON.stringify(answer.body)).toMatchObject({
        state: "more",
        step: "clear",
      });
      expect(sendsTo(calls, ADMIN_MAIL)).toHaveLength(1);
    });
    expectClosed(ID);
    await finish();
    expectMoved(new Map([...before, [LATE_FILE, "late"]]));
  });

  test("the record was opened, and the file is gone again: the entry stays all the same", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    const answer = await during(
      writesPolicy,
      () => w.db.run("UPDATE dataset_migrations SET emptied_at = NULL"),
      () => w.move(ID),
    );
    expect(answer.body).toMatchObject({ state: "more", step: "clear" });
    expectClosed(ID);
  });

  test("a call that is at work is not disturbed, and the look says that it could not look", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    w.mayBePublic(ID);
    const answer = await during(
      writesPolicy,
      async () => {
        put(`${OLD}${LATE_FILE}`, text("late"));
        const look = await lookAtMovedDatasets(w.env());
        expect(look).toMatchObject({ looked: 1, reopened: 0, failed: 1 });
        expect(w.moveRecord(ID).emptied_at).toBeTruthy();
      },
      () => w.move(ID),
    );
    expect(answer.body).toMatchObject({ state: "more", step: "clear" });
    expectClosed(ID);
  });

  test("done is not said of a record that does not say so", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    // Another call took the record back to before the end, and nothing asks for the entry.
    const answer = await during(
      (method, url) => method === "GET" && url.searchParams.get("prefix") === OLD,
      () => w.db.run("UPDATE dataset_migrations SET entry_dropped_at = NULL"),
      () => w.move(ID),
      2,
    );
    expect(answer.status).toBe(500);
    expect(answer.body.error).toContain("its record does not say so");
    expect(state(await w.move(ID))).toBe("done");
  });

  test("a policy that was written before the call was cut off is put right when the file is found", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    w.mayBePublic(ID);
    // The read-back fails, three times each way of asking.
    w.s3.inject("GetBucketPolicy", { status: 403, code: "AccessDenied", after: 1, times: 1 });
    const answer = await during(
      writesPolicy,
      () => put(`${OLD}${LATE_FILE}`, text("late")),
      () => w.move(ID),
    );
    expect(answer.status).toBe(500);
    expectClosed(ID);
  });

  test("--drop-entries: every one of them is looked at, whatever was found at the first", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `nm09870${i}`);
    let policy = w.policy();
    for (const id of ten) {
      movedRow(id);
      policy = addPrivateDataset(policy, BUCKET, id);
    }
    w.s3.setBucketPolicy(policy);
    put("prepublish/access-probe.txt", text("probe"));
    const [seen, unseen] = ["nm098703", "nm098707"];
    const answer = await during(
      writesPolicy,
      async () => {
        outlast();
        put(`${seen}/${LATE_FILE}`, text("late"));
        expect(await lookAtMovedDatasets(w.env())).toMatchObject({ reopened: 1, failed: 0 });
        put(`${unseen}/${LATE_FILE}`, text("late"));
      },
      () => w.move(ID, { action: "drop_entries" }),
    );
    expect(answer.body).toMatchObject({ state: "more", step: "clear" });
    expect(answer.body.message).toContain(seen);
    for (const id of [seen, unseen]) expectClosed(id);
    for (const id of ten) {
      if (id !== seen && id !== unseen) expect(w.moveRecord(id).entry_dropped_at, id).toBeTruthy();
    }
  });
});

describe("a publication and a move of one dataset, whichever is first", () => {
  const ofRepo = (url: URL) => url.pathname === `/repos/nemarDatasets/${ID}`;
  /** GitHub is told to make the repository public, which is the first thing a publication changes. */
  const showsRepo = (method: string, url: URL) => method === "PATCH" && ofRepo(url);
  const claims = () => w.db.query("SELECT dataset_id FROM direct_publications").all();
  const ROUTES: Array<[string, () => Promise<boolean>]> = [
    ["direct", async () => (await w.call("POST", `/datasets/${ID}/publish`, {})).status === 200],
    [
      "restored",
      async () => {
        // It asks what the repository is before it changes it; the stand-in has them all public.
        const real = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          const reads = (init?.method ?? "GET") === "GET" && !(input instanceof Request);
          return reads && ofRepo(url) ? Response.json({ private: true }) : real(input, init);
        }) as typeof fetch;
        try {
          return (await applyDatasetVisibility(w.env(), ID, "public")).ok;
        } finally {
          globalThis.fetch = real;
        }
      },
    ],
  ];

  test.each(ROUTES)("%s: a move does not begin while it is under way", async (_name, publish) => {
    legacy();
    w.mayBePublic(ID);
    let move: Answer | null = null;
    const published = await during(
      showsRepo,
      async () => {
        expect(claims()).toHaveLength(1);
        // Everything it reads says yes, so the statement that begins it has to say no.
        expect((await w.move(ID, { execute: false })).body.error).toContain("under way");
        move = await w.move(ID);
      },
      publish,
    );
    expect(published).toBe(true);
    expect((move as Answer | null)?.status).toBe(409);
    expect(w.where(ID)).toEqual({ storage_location: "public", visibility: "public" });
    expect(w.moveRecord(ID)).toBeNull();
    expect(w.hasEntry(ID)).toBe(false);
    expect(claims()).toEqual([]);
  });

  test.each(ROUTES)(
    "%s: one that is slower than its claim takes everything back when a move began",
    async (_name, publish) => {
      legacy();
      const asked: string[] = [];
      const published = await during(
        writesPolicy,
        async () => {
          w.db.run("UPDATE direct_publications SET until = datetime('now', '-1 seconds')");
          expect(state(await w.move(ID))).toBe("waiting");
          // From the write of the policy to its revert the files are open. No order can prevent that.
          w.mayBePublic(ID);
        },
        () =>
          during(
            (method, url) => {
              if (showsRepo(method, url)) asked.push(url.pathname);
              return false;
            },
            () => {},
            publish,
            0,
          ),
      );
      expect(published).toBe(false);
      expect(asked).toHaveLength(2);
      expect(w.where(ID)).toEqual({ storage_location: "migrating", visibility: "private" });
      expect(w.hasEntry(ID)).toBe(true);
      expect(claims()).toEqual([]);
      await finish();
      expectMoved();
    },
  );

  test.each(ROUTES)("%s: it does not begin while a move is under way", async (_name, publish) => {
    legacy();
    await reach("migrating");
    const writes = w.s3.opCount("PutBucketPolicy");
    expect(await publish()).toBe(false);
    expect(await claimDirectPublication(w.env().DB, ID)).toBeNull();
    expect(claims()).toEqual([]);
    expect(w.s3.opCount("PutBucketPolicy")).toBe(writes);
    expect(w.where(ID).visibility).toBe("private");
  });

  test("a move that begins after the route read the row: refused before anything is changed", async () => {
    legacy();
    // The claim's first statement clears old claims away, so this runs between that read and the claim.
    w.db.run("INSERT INTO direct_publications VALUES ('old', 'nm000999', '2026-01-01')");
    w.db.run(
      `CREATE TRIGGER begun AFTER DELETE ON direct_publications BEGIN
         UPDATE datasets SET storage_location = 'migrating' WHERE dataset_id = '${ID}';
       END`,
    );
    const asked: string[] = [];
    const answer = await during(
      (method, url) => {
        if (showsRepo(method, url)) asked.push(url.pathname);
        return false;
      },
      () => {},
      () => w.call("POST", `/datasets/${ID}/publish`, {}),
      0,
    );
    expect(answer).toMatchObject({ status: 409, body: { code: "migration_running" } });
    expect(asked).toEqual([]);
    expect(w.s3.opCount("PutBucketPolicy")).toBe(0);
    expect(w.where(ID)).toEqual({ storage_location: "migrating", visibility: "private" });
  });

  test("the move's own statement refuses, whatever was read before", async () => {
    legacy();
    const env = w.env();
    const claim = (await claimDirectPublication(env.DB, ID)) as string;
    expect(await beginMove(env.DB, { userId: null }, ID, null)).toBe(false);
    expect(w.where(ID).storage_location).toBe("public");
    w.db.run("UPDATE direct_publications SET until = datetime('now', '-1 seconds')");
    expect(await beginMove(env.DB, { userId: null }, ID, null)).toBe(true);
    await releaseDirectPublication(env.DB, claim);
    expect(claims()).toEqual([]);
  });

  test.each<[Point | "returning", string]>([
    ["migrating", "move"],
    ["prepublish", "move"],
    ["emptied", "move"],
    ["emptied", "drop_entries"],
    ["migrating", "rollback"],
    ["done", "rollback"],
    ["returning", "rollback"],
  ])("no step works on a dataset that is public: %s, %s", async (point, action) => {
    legacy();
    if (point === "returning") {
      await reach("prepublish");
      await w.move(ID, { action: "rollback" });
    } else await reach(point);
    w.later(ID, 8);
    w.mayBePublic(ID);
    if (point !== "done") w.loseEntry(ID);
    w.db.run("UPDATE datasets SET visibility = 'public'");
    const [location, writes] = [w.where(ID).storage_location, w.s3.opCount("PutBucketPolicy")];
    const answer = await w.move(ID, { action });
    expect(answer, JSON.stringify(answer.body)).toMatchObject({
      status: 409,
      body: { code: "not_private" },
    });
    expect(w.s3.opCount("PutBucketPolicy")).toBe(writes);
    expect(w.hasEntry(ID)).toBe(false);
    expect(w.where(ID)).toEqual({ storage_location: location, visibility: "public" });
  });
});

describe("a policy write that ends after it left another private dataset open", () => {
  const OTHER = "nm098800";
  /** Another writer puts back a policy without the entry of `OTHER` before each read-back from the nth on. */
  const loseOther = (...reads: number[]) => {
    for (const n of reads) w.next("GetBucketPolicy", () => w.loseEntry(OTHER), n);
  };
  const dropIt = (beforeWrite: () => Promise<void> = async () => {}, mayGrow = false) =>
    dropMovedEntries(s3OptionsFromEnv(w.env()), policyWriteContext(w.env()), [ID], {
      mayGrow,
      dryRun: false,
      beforeWrite,
    });
  async function world(): Promise<void> {
    w.legacy(OTHER, { [DATA]: text("a recording") });
    legacy();
    await reach("emptied");
    w.mayBePublic(OTHER);
  }
  async function ends(
    act: () => Promise<unknown>,
    words: string,
    restored: boolean,
  ): Promise<unknown> {
    return withMailCapture(async (calls) => {
      const err = await act().then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(String(err)).toContain(OTHER);
      expect(String(err)).toContain(words);
      expect(w.hasEntry(OTHER)).toBe(restored);
      const mails = sendsTo(calls, ADMIN_MAIL).map((mail) => JSON.stringify(mail));
      const ours = mails.filter((mail) => mail.includes(OTHER));
      expect(ours).toHaveLength(1);
      expect(ours[0]).toContain(restored ? "were put back" : "could NOT be put back");
      return err;
    });
  }

  /** The nth request for the policy from now on is answered with an error, and the ones after it are not. */
  const noPolicy = (n: number, times = 1) =>
    w.s3.inject("GetBucketPolicy", {
      status: 503,
      code: "ServiceUnavailable",
      after: n - 1,
      times,
    });
  const BOTH: Array<[string, () => Promise<unknown>]> = [
    ["a drop", () => dropIt()],
    ["a rewrite", () => rewrite()],
  ];
  async function lossy(): Promise<void> {
    await world();
    addsDerivative();
  }

  test.each(BOTH)("the second write is refused: %s", async (_name, act) => {
    await lossy();
    loseOther(2);
    w.s3.inject("PutBucketPolicy", { status: 409, code: "OperationAborted", after: 1, times: 1 });
    await ends(act, "HTTP 409", true);
  });

  test.each(BOTH)("the policy cannot be read for the second write: %s", async (_name, act) => {
    await lossy();
    loseOther(2);
    noPolicy(3);
    await ends(act, "503", true);
  });

  test.each(BOTH)("the write cannot be read back: %s", async (_name, act) => {
    await lossy();
    loseOther(2);
    noPolicy(2);
    await ends(act, "503", true);
  });

  test.each(BOTH)("the write was made, and its answer was lost: %s", async (_name, act) => {
    await lossy();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await real(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!(input instanceof Request) || !writesPolicy(input.method, url)) return response;
      globalThis.fetch = real;
      // It was made, from a read that is older than the entry of the other.
      w.loseEntry(OTHER);
      return new Response("", { status: 500 });
    }) as typeof fetch;
    try {
      await ends(act, "HTTP 500", true);
    } finally {
      globalThis.fetch = real;
    }
  });

  test.each(BOTH)("the database does not say who has to be private: %s", async (_name, act) => {
    await lossy();
    loseOther(2);
    // Between the write and its read-back; the question after that is answered again.
    w.next("GetBucketPolicy", () => w.db.run("ALTER TABLE publication_requests RENAME TO away"), 2);
    w.next("GetBucketPolicy", () => w.db.run("ALTER TABLE away RENAME TO publication_requests"), 3);
    await ends(act, "publication_requests", true);
  });

  test.each(BOTH)("a dataset that was just created is not in the list: %s", async (_name, act) => {
    await lossy();
    // Its row and its entry came after the policy was read, so the write took the entry out.
    w.next("PutBucketPolicy", () =>
      w.db.run(
        "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility) SELECT 'nm098900', 'x', owner_user_id, 'private' FROM datasets LIMIT 1",
      ),
    );
    noPolicy(2);
    await withMailCapture(async (calls) => {
      await expect(act()).rejects.toThrow("nm098900");
      expect(w.hasEntry("nm098900")).toBe(true);
      expect(JSON.stringify(sendsTo(calls, ADMIN_MAIL))).toContain("nm098900");
    });
  });

  test.each(BOTH)(
    "nobody can say: %s: one alarm, no write, and none is said to be lost",
    async (_name, act) => {
      await lossy();
      noPolicy(2, 2);
      await withMailCapture(async (calls) => {
        const err = await act().then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(String(err)).toContain("NOT KNOWN");
        expect(String(err)).not.toContain("lost");
        expect(String(err)).not.toContain(OTHER);
        const mails = sendsTo(calls, ADMIN_MAIL);
        expect(mails).toHaveLength(1);
        expect(JSON.stringify(mails)).toContain("could not be verified");
        expect(JSON.stringify(mails)).not.toContain("were lost");
      });
      expect(w.s3.opCount("PutBucketPolicy")).toBe(1);
    },
  );

  test.each(BOTH)(
    "nobody can say of the second write: the one known to be lost is named: %s",
    async (_name, act) => {
      await lossy();
      loseOther(2, 4);
      // The read-back of the second write, and the look after it; then it answers again.
      noPolicy(4, 2);
      await withMailCapture(async (calls) => {
        const err = String(
          await act().then(
            () => null,
            (thrown: unknown) => thrown,
          ),
        );
        expect(err).toContain("NOT KNOWN");
        expect(err).toContain(`were lost and put back: ${OTHER}`);
        const mail = JSON.stringify(sendsTo(calls, ADMIN_MAIL));
        expect(mail).toContain("It is not known whether");
        expect(mail).toContain(OTHER);
      });
      expect(w.hasEntry(OTHER)).toBe(true);
      expect(w.s3.opCount("PutBucketPolicy")).toBe(3);
    },
  );

  test.each(BOTH)(
    "the write was refused and nothing is lost: the error is its own, and nobody is told: %s",
    async (_name, act) => {
      await lossy();
      w.s3.inject("PutBucketPolicy", { status: 403, code: "AccessDenied", times: 1 });
      await withMailCapture(async (calls) => {
        await expect(act()).rejects.toThrow(/^Failed to update bucket policy: HTTP 403/);
        expect(sendsTo(calls, ADMIN_MAIL)).toEqual([]);
      });
      expect(w.s3.opCount("PutBucketPolicy")).toBe(1);
    },
  );

  test.each(BOTH)(
    "the policy was deleted meanwhile: no other is made, which would open the bucket: %s",
    async (_name, act) => {
      await lossy();
      w.next("GetBucketPolicy", () => w.s3.setBucketPolicy(null), 2);
      await act().catch(() => {});
      expect(w.s3.opCount("PutBucketPolicy")).toBe(1);
      w.s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    },
  );

  test("the entries that go are not put back by it, but for one that must stay by now", async () => {
    await lossy();
    // The answer to who lacks an entry has every dataset of the last 15 minutes in it.
    w.db.run("UPDATE datasets SET created_at = datetime('now') WHERE dataset_id = ?", [ID]);
    noPolicy(2);
    await expect(dropIt()).rejects.toThrow(/^Failed to (get|read)/);
    expect(w.hasEntry(ID)).toBe(false);
    // Again, and the daily look finds a file between the write and the read-back.
    w.s3.setBucketPolicy(addPrivateDataset(w.policy(), BUCKET, ID));
    w.next("GetBucketPolicy", () => w.db.run("UPDATE dataset_migrations SET emptied_at = NULL"), 2);
    noPolicy(2);
    await expect(dropIt()).rejects.toThrow(ID);
    expect(w.hasEntry(ID)).toBe(true);
  });

  test("it could not be read back in three tries", async () => {
    await world();
    loseOther(2, 4, 6);
    await ends(() => dropIt(), "after 3 attempts", true);
  });

  test("a file was found before the second write", async () => {
    await world();
    loseOther(2);
    let writes = 0;
    const err = await ends(
      () =>
        dropIt(async () => {
          if (++writes === 2) throw new Error("something is stored there");
        }),
      "something is stored there",
      true,
    );
    expect((err as Error).cause).toBeInstanceOf(Error);
  });

  test("the policy would grow by now", async () => {
    await world();
    loseOther(2);
    w.next(
      "GetBucketPolicy",
      () => {
        // Another writer again: its decade is one entry, with this dataset's inside.
        let policy = w.policy();
        for (let i = 0; i < 10; i++) policy = addPrivateDataset(policy, BUCKET, `nm09870${i}`);
        w.s3.setBucketPolicy(policy);
      },
      3,
    );
    await ends(() => dropIt(), "nothing more was written", true);
  });

  /** Something for a rewrite to do. */
  const addsDerivative = () =>
    w.db.run(
      "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, license_tier) SELECT 'nm000333', 'x', owner_user_id, 'public', 'noderiv' FROM datasets LIMIT 1",
    );
  /** Another writer again: not a byte is left for one more entry. */
  const fill = () => {
    let policy = w.policy();
    for (let i = 100_000; ; i += 2) {
      const next = addPrivateDataset(policy, BUCKET, `on${i}`);
      if (policyByteSize(next) > MAX_BUCKET_POLICY_BYTES) break;
      policy = next;
    }
    w.s3.setBucketPolicy(policy);
  };
  const rewrite = () =>
    rewriteDerivativeCarveOuts(s3OptionsFromEnv(w.env()), policyWriteContext(w.env()));

  test.each([
    ["a drop", () => dropIt()],
    ["a rewrite", rewrite],
  ])(
    "the policy is full by now: it cannot be put back, and that is the alarm: %s",
    async (_name, act) => {
      await world();
      addsDerivative();
      loseOther(2);
      w.next("GetBucketPolicy", fill, 3);
      const err = await ends(act, "Bucket policy full", false);
      expect(err).toBeInstanceOf(BucketPolicyFullError);
    },
  );

  test("a rewrite of the derivative entries does the same", async () => {
    await world();
    addsDerivative();
    loseOther(2, 4, 6);
    await ends(rewrite, "after 3 attempts", true);
  });

  test("the command names them, and goes on when it is run again", async () => {
    await world();
    w.later(ID, 8);
    loseOther(2, 4, 6);
    const answer = await w.move(ID);
    expect(answer.status).toBe(500);
    expect(answer.body.error).toContain(OTHER);
    expect(state(await w.move(ID))).toBe("done");
    expect(w.hasEntry(OTHER)).toBe(true);
    expectMoved();
  });
});

describe("a late file is never lost", () => {
  const X = "version/late.json";

  test.each<[string, string, number]>([
    [
      "a multipart upload that was begun before the copy",
      '"0123456789abcdef0123456789abcdef-2"',
      60,
    ],
    ["one that was begun before the move", '"0123456789abcdef0123456789abcdef-2"', 60 * 24],
    ["one with a plain checksum, dated from its beginning", "", 60],
  ])("over one that was copied already, before the delete: %s", async (_name, etag, minutes) => {
    legacy();
    await reach("prepublish");
    put(`${OLD}${X}`, text("one"));
    w.later(ID, 3);
    // Copied by the look for late files; then the upload ends, dated before that copy.
    const last = await during(
      (method) => method === "DELETE",
      () => {
        expect(w.read(`${NEW}${X}`)).toBe("one");
        put(`${OLD}${X}`, text("two, and other"));
        if (etag !== "") Object.assign(at(`${OLD}${X}`) as object, { etag });
        w.date(`${OLD}${X}`, Date.now() - minutes * 60_000);
      },
      async () => (await w.through(ID)).last,
    );
    expect(last).toMatchObject({
      status: 409,
      body: { code: "migration_stopped", files: [{ key: `${OLD}${X}`, because: "differs" }] },
    });
    expect(w.read(`${OLD}${X}`)).toBe("two, and other");
    expect(w.read(`${NEW}${X}`)).toBe("one");
    expect(w.hasEntry(ID)).toBe(true);
  });

  test("a rewrite at the new place still answers for the late file that was copied", async () => {
    legacy();
    await reach("prepublish");
    put(`${OLD}${X}`, text("one"));
    w.later(ID, 3);
    await during(
      (method) => method === "DELETE",
      () => put(`${NEW}${X}`, text("made anew")),
      () => w.through(ID),
    );
    await finish();
    expectMoved(new Map([...before, [X, "made anew"]]));
    expect(w.db.query("SELECT COUNT(*) AS n FROM dataset_migration_copies").get()).toEqual({
      n: 0,
    });
  });

  test.each([false, true])(
    "a rollback does not write over it; the move had named it before: %p",
    async (named) => {
      legacy();
      const path = "version/v0.1.0.json";
      await reach("prepublish");
      put(`${NEW}${path}`, text("the dataset's own"));
      put(`${NEW}qa/report.html`, text("written anew"));
      put(`${OLD}${path}`, text("a late one"));
      if (named) {
        w.later(ID, 3);
        expect((await w.through(ID)).last.body.files).toEqual([
          { key: `${OLD}${path}`, because: "differs" },
        ]);
      }
      expect(state(await w.move(ID, { action: "rollback" }))).toBe("waiting");
      w.later(ID, 3);
      const stopped = (await w.through(ID, { action: "rollback" })).last;
      expect(stopped, JSON.stringify(stopped.body)).toMatchObject({
        status: 409,
        body: { step: "return", files: [{ key: `${OLD}${path}`, because: "differs" }] },
      });
      expect(stopped.body.error).toContain("were not replaced");
      expect(w.read(`${OLD}${path}`)).toBe("a late one");
      expect(w.where(ID).storage_location).toBe("returning");
      // Again, and it is the same; then a person settles it.
      expect((await w.through(ID, { action: "rollback" })).last.status).toBe(409);
      w.s3.putDeleteMarker(BUCKET, `${OLD}${path}`);
      expect(state((await w.through(ID, { action: "rollback" })).last)).toBe("done");
      expect(w.read(`${OLD}${path}`)).toBe("the dataset's own");
      expect(w.read(`${OLD}qa/report.html`)).toBe("written anew");
    },
  );

  test("a rollback does not write over a late data file that no digest names", async () => {
    legacy();
    const worm = "objects/WORM-s9-m17--sub-01/eeg/notes.txt";
    await reach("prepublish");
    put(`${OLD}${worm}`, text("rewritten"));
    expect(state(await w.move(ID, { action: "rollback" }))).toBe("waiting");
    w.later(ID, 3);
    const stopped = (await w.through(ID, { action: "rollback" })).last;
    expect(stopped.body.files).toEqual([{ key: `${OLD}${worm}`, because: "differs" }]);
    expect(w.read(`${OLD}${worm}`)).toBe("rewritten");
  });

  test("an upload to the new place wins over a late data file that is being copied there", async () => {
    legacy();
    const worm = "objects/WORM-s4-m18--sub-02/eeg/notes.txt";
    await reach("prepublish");
    put(`${OLD}${worm}`, text("late"));
    w.later(ID, 3);
    const last = await during(
      (method, url) => method === "PUT" && url.pathname.includes("WORM-s4"),
      () => put(`${NEW}${worm}`, text("mine")),
      async () => (await w.through(ID)).last,
    );
    expect(w.read(`${NEW}${worm}`)).toBe("mine");
    expect(w.s3.versions(BUCKET, `${NEW}${worm}`)).toHaveLength(1);
    expect(last.body.files).toEqual([{ key: `${OLD}${worm}`, because: "differs" }]);
  });
});

describe("a call that is slower than its lease", () => {
  const TAKEN = { status: 409, body: { code: "migration_taken_over" } };
  /** The look at the source's folders, which is the last thing before the place is recorded. */
  const beforeRecording = (method: string, url: URL) =>
    method === "GET" && url.searchParams.get("delimiter") === "/";
  const commits = (method: string, url: URL) =>
    method === "PATCH" && url.pathname.includes("/git/refs/heads");
  const rollback = async () => (await w.through(ID, { action: "rollback" })).last;

  test("another took the move back: the branch stays where the files are", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    const stale = await during(
      beforeRecording,
      async () => {
        outlast();
        expect(state(await rollback())).toBe("done");
      },
      () => w.move(ID),
    );
    expect(stale).toMatchObject(TAKEN);
    expect(w.recordedLog(ID)).not.toContain(NEW);
    expectBack();
    expect(w.moveRecord(ID).stopped_reason).toBeNull();
  });

  test("the row is at another place, though nobody took its lease: the branch is not touched", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    const stale = await during(
      beforeRecording,
      () => {
        w.db.run("UPDATE datasets SET storage_location = 'public'");
      },
      () => w.move(ID),
    );
    expect(stale).toMatchObject(TAKEN);
    expect(w.recordedLog(ID)).not.toContain(NEW);
  });

  test("another went on: it changes nothing any more", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    let row: unknown;
    const stale = await during(
      beforeRecording,
      async () => {
        outlast();
        expect(state((await w.through(ID)).last)).toBe("waiting");
        row = w.moveRecord(ID);
      },
      () => w.move(ID),
    );
    expect(stale).toMatchObject(TAKEN);
    expect(w.moveRecord(ID)).toEqual(row as never);
    expect(recorded()).toBe(`${NEW}objects/`);
    await finish();
    expectMoved();
    expect(w.audits(ID)).toEqual(["begun", "moved", "clearing", "emptied", "entry_dropped"]);
  });

  test("the row changed while the place was being recorded: the branch follows the row", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    const stale = await during(
      commits,
      async () => {
        outlast();
        expect(state(await rollback())).toBe("done");
      },
      () => w.move(ID),
    );
    expect(stale).toMatchObject(TAKEN);
    expect(w.recordedLog(ID)).toContain(`${NEW}objects/`);
    expectBack();
  });

  test("another holds it while the place is being recorded: the row does not change", async () => {
    legacy();
    await reach("migrating");
    w.later(ID, 3);
    const stale = await during(
      commits,
      () => {
        w.db.run("UPDATE dataset_migrations SET lease = 'another'");
      },
      () => w.move(ID),
    );
    expect(stale).toMatchObject(TAKEN);
    expect(w.where(ID).storage_location).toBe("migrating");
    expect(w.moveRecord(ID).migrated_at).toBeNull();
    expect(recorded()).toBe(`${OLD}objects/`);
  });

  /** Another call has the lease now, and has done nothing yet. */
  const overtaken = () => {
    w.db.run("UPDATE dataset_migrations SET lease = 'another'");
  };
  const oldBranch = () =>
    w.pushRemoteLine(ID, w.stagedLine(ID, Math.floor(Date.now() / 1000) + 600).replace(NEW, OLD));

  test("on the way back, while the place is being recorded: the row does not change", async () => {
    legacy();
    await reach("prepublish");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    expect(await during(commits, overtaken, rollback)).toMatchObject(TAKEN);
    expect(w.where(ID).storage_location).toBe("returning");
    expect(recorded()).toBe(`${NEW}objects/`);
  });

  test("while the way back is being prepared: it is not closed", async () => {
    legacy();
    await reach("done");
    expect(await during(writesPolicy, overtaken, rollback)).toMatchObject(TAKEN);
    expect(w.where(ID).storage_location).toBe("prepublish");
    expect(w.moveRecord(ID).returning_at).toBeNull();
    // The record asked for the entry before, so it is there.
    expect(w.hasEntry(ID)).toBe(true);
  });

  test("right after it had made sure: the statement that closes it asks once more", async () => {
    legacy();
    await reach("done");
    // The second time it makes sure is right before that statement.
    w.db.run(
      `CREATE TRIGGER taken AFTER UPDATE OF lease_until ON dataset_migrations
         WHEN OLD.rollback_at IS NOT NULL AND NEW.lease IS NOT NULL
       BEGIN UPDATE dataset_migrations SET lease = 'another' WHERE dataset_id = NEW.dataset_id; END`,
    );
    expect((await rollback()).status).not.toBe(200);
    expect(w.where(ID).storage_location).toBe("prepublish");
    expect(w.moveRecord(ID).returning_at).toBeNull();
  });

  test("while the old place is looked at for the last time: the end is not recorded", async () => {
    legacy();
    await reach("prepublish");
    w.later(ID, 3);
    const stale = await during(
      (method, url) => method === "GET" && url.searchParams.get("max-keys") === "1",
      overtaken,
      () => w.through(ID),
    );
    expect(stale.last).toMatchObject(TAKEN);
    expect(w.live(OLD)).toEqual([]);
    expect(w.moveRecord(ID).emptied_at).toBeNull();
  });

  test.each(["prepublish", "done"] as const)(
    "while it reads a branch that names the old place: it does not correct it: at %s",
    async (point) => {
      legacy();
      await reach(point);
      w.later(ID, 3);
      oldBranch();
      const stale = await during(
        (method, url) => method === "GET" && url.pathname.endsWith("/contents/remote.log"),
        overtaken,
        () => w.through(ID),
      );
      expect(stale.last).toMatchObject(TAKEN);
      expect(recorded()).toBe(`${OLD}objects/`);
    },
  );

  test("the same on the way back, when another took it over", async () => {
    legacy();
    await reach("prepublish");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    const stale = await during(
      beforeRecording,
      () => {
        w.db.run("UPDATE dataset_migrations SET lease = 'another'");
      },
      rollback,
    );
    expect(stale).toMatchObject(TAKEN);
    expect(recorded()).toBe(`${NEW}objects/`);
    expect(w.where(ID).storage_location).toBe("returning");
    outlast();
    expect(state(await rollback())).toBe("done");
    expectBack();
  });

  test("its next copy is not made", async () => {
    legacy({ ...FILES, ...many(10) });
    await reach("migrating");
    w.later(ID, 3);
    // Long enough that the call does not end by itself first.
    w.limits = { inFlight: 1, callMs: 3_600_000 };
    let made = 0;
    try {
      const stale = await during(
        (method, url) => method === "HEAD" && url.pathname.includes(`/${NEW}`),
        async () => {
          outlast();
          expect(state(await rollback())).toBe("done");
          made = w.s3.opCount("CopyObject");
          setSystemTime(new Date(Date.now() + 16 * 60_000));
        },
        () => w.move(ID),
        3,
      );
      expect(stale).toMatchObject(TAKEN);
    } finally {
      setSystemTime();
    }
    expect(w.s3.opCount("CopyObject")).toBe(made);
    expect(made).toBeLessThan(10);
    expectBack();
  });

  test("a slow call that nobody overtook goes on: it renews its lease", async () => {
    legacy();
    w.limits = { callMs: 3_600_000 };
    await reach("migrating");
    w.later(ID, 3);
    try {
      const answer = await during(
        (method, url) => method === "HEAD" && url.pathname.includes(`/${NEW}`),
        () => {
          w.db.run("UPDATE dataset_migrations SET lease_until = datetime('now', '-1 seconds')");
          setSystemTime(new Date(Date.now() + 2 * 60_000));
        },
        () =>
          during(
            beforeRecording,
            async () => expect((await w.move(ID)).body.code).toBe("migration_busy"),
            () => w.move(ID),
          ),
      );
      expect(state(answer)).toBe("waiting");
      expect(
        w.db.query("SELECT COUNT(*) AS n FROM dataset_migrations WHERE lease IS NULL").get(),
      ).toEqual({ n: 1 });
    } finally {
      setSystemTime();
    }
  });

  test("its next group of old files is not deleted", async () => {
    legacy(many(120));
    await reach("prepublish");
    w.later(ID, 3);
    w.limits = { inFlight: 1 };
    const stale = await during(
      (method) => method === "DELETE",
      () => {
        w.db.run("UPDATE dataset_migrations SET lease = 'another'");
      },
      () => w.through(ID),
      50,
    );
    expect(stale.last).toMatchObject(TAKEN);
    // The group it was at ends; its own conditions were asked at its beginning.
    expect(w.s3.opCount("DeleteObject")).toBe(50);
  });

  test("nor its first, when it was overtaken while it listed them", async () => {
    legacy();
    await reach("prepublish");
    w.later(ID, 3);
    const stale = await during(
      (method, url) =>
        method === "GET" &&
        url.searchParams.get("prefix") === OLD &&
        w.moveRecord(ID).clearing_at !== null,
      () => {
        w.db.run("UPDATE dataset_migrations SET lease = 'another'");
      },
      () => w.through(ID),
    );
    expect(stale.last).toMatchObject(TAKEN);
    expect(w.s3.opCount("DeleteObject")).toBe(0);
  });

  test("it does not write the policy", async () => {
    legacy();
    await reach("emptied");
    w.later(ID, 8);
    const stale = await during(
      (method, url) => method === "GET" && url.searchParams.get("max-keys") === "1",
      async () => {
        outlast();
        expect(state(await w.move(ID, { action: "rollback" }))).toBe("waiting");
      },
      () => w.move(ID),
    );
    expect(stale).toMatchObject(TAKEN);
    expect(w.s3.opCount("PutBucketPolicy")).toBe(0);
    expect(w.hasEntry(ID)).toBe(true);
    expect(w.where(ID).storage_location).toBe("returning");
  });
});

describe("the last looks", () => {
  test("a move that is over does not say so while a file is at its public place", async () => {
    legacy();
    await reach("done");
    w.mayBePublic(ID);
    put(`${OLD}${LATE}`, late);
    const dry = await w.move(ID, { execute: false });
    expect(dry.body).toMatchObject({ state: "ready", step: "clear" });
    expect(dry.body.message).toContain("anyone who knows its name may read it");
    expect(w.hasEntry(ID)).toBe(false);
    await withMailCapture(async (calls) => {
      expect((await w.move(ID)).body).toMatchObject({ state: "more", step: "clear" });
      expect(sendsTo(calls, ADMIN_MAIL)).toHaveLength(1);
    });
    expect(w.hasEntry(ID)).toBe(true);
    await finish();
    expectMoved(new Map([...before, [LATE, "arrived late"]]));
  });

  test.each([false, true])(
    "nor when the place could not be listed; --apply: %p",
    async (execute) => {
      legacy();
      await reach("done");
      fail("ListObjectsV2", 0);
      const answer = await w.move(ID, { execute });
      expect(answer.status).toBe(500);
      expect(JSON.stringify(answer.body)).not.toContain("nothing is left");
      expect(state(await w.move(ID))).toBe("done");
    },
  );

  test("after a rollback, a clone made during the move named prepublish/ again: the copy there has to stay", async () => {
    legacy();
    await reach("prepublish");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    const again = async (body = {}) => (await w.through(ID, { action: "rollback", ...body })).last;
    expect(state(await again())).toBe("done");
    w.db.run("UPDATE dataset_migrations SET rolled_back_at = datetime('now', '-8 hours')");
    const line = w.stagedLine(ID, Math.floor(Date.now() / 1000) + 600);
    w.pushRemoteLine(ID, line);
    expect(recorded()).toBe(`${NEW}objects/`);

    w.annexBranchAway = true;
    const unread = await again();
    expect(unread.status).toBe(500);
    expect(JSON.stringify(unread.body)).not.toContain("may delete");
    w.annexBranchAway = false;

    const dry = await again({ execute: false });
    expect(dry.body).toMatchObject({ state: "ready", step: "record" });
    expect(dry.body.message).toContain("do not delete the copy there");
    expect(recorded()).toBe(`${NEW}objects/`);

    const done = await again();
    expect(done.body).toMatchObject({ state: "done", step: "leftover" });
    expect(done.body.message).toContain("may delete that copy");
    expect(recorded()).toBe(`${OLD}objects/`);
    expect(w.moveRecord(ID).lease).toBeNull();
  });

  test("a clone that named the old place after the last file went: recorded again before the end is", async () => {
    legacy();
    await reach("prepublish");
    w.later(ID, 3);
    const answer = await during(
      (method, url) =>
        method === "GET" &&
        url.searchParams.get("prefix") === OLD &&
        url.searchParams.get("max-keys") === "1",
      () =>
        w.pushRemoteLine(
          ID,
          w.stagedLine(ID, Math.floor(Date.now() / 1000) + 600).replace(NEW, OLD),
        ),
      async () => {
        for (;;) {
          const said = await w.move(ID);
          if (w.live(OLD).length === 0) return said;
          expect(state(said)).toBe("more");
        }
      },
    );
    expect(answer.body).toMatchObject({ state: "more", step: "clear" });
    expect(w.moveRecord(ID).emptied_at).toBeNull();
    expect(recorded()).toBe(`${NEW}objects/`);
    await finish();
    expectMoved();
  });

  test("an entry that had to be written again on the way back does not prove the place private", async () => {
    legacy();
    await reach("done");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    w.mayBePublic(ID);
    w.loseEntry(ID);
    const policy = w.policy();
    policy.Statement.push({
      Sid: "Other",
      Effect: "Allow",
      Principal: "*",
      Action: "s3:GetObject",
      NotResource: `arn:aws:s3:::${BUCKET}/prepublish/*`,
    });
    w.s3.setBucketPolicy(policy);
    const copies = w.s3.opCount("CopyObject");
    expect(await w.move(ID, { action: "rollback" })).toMatchObject({
      status: 409,
      body: { code: "migration_stopped", step: "return" },
    });
    expect(w.hasEntry(ID)).toBe(true);
    expect(w.s3.opCount("CopyObject")).toBe(copies);
    expect(w.live(OLD)).toEqual([]);
  });

  test("what stayed under prepublish/ after a rollback is not said to be free before a job could be over", async () => {
    legacy();
    await reach("prepublish");
    await w.move(ID, { action: "rollback" });
    w.later(ID, 3);
    const again = async (body = {}) => (await w.through(ID, { action: "rollback", ...body })).last;
    expect(state(await again())).toBe("done");
    expect((await again()).body).toMatchObject({ state: "waiting", step: "leftover" });
    // A job that began before the rollback ends its upload after it.
    put(`${NEW}nemar-derivatives/run/late.json`, text("the only one"));
    put(`${NEW}qa/report.html`, text("another"));
    const passed = (minutes: number) =>
      w.db.run(
        `UPDATE dataset_migrations SET rolled_back_at = datetime('now', '-${minutes} minutes')`,
      );
    passed(419);
    expect(state(await again())).toBe("waiting");
    passed(421);
    w.limits = { requests: 1, inFlight: 1 };
    const kept = await again();
    expect(kept).toMatchObject({
      status: 409,
      body: {
        files: [
          { key: `${NEW}nemar-derivatives/run/late.json`, because: "missing" },
          { key: `${NEW}qa/report.html`, because: "differs" },
        ],
      },
    });
    expect(kept.body.error).toContain("Do not delete that copy");
    // Copied by a person, and looked at again. Nothing was changed by the looking.
    put(`${OLD}nemar-derivatives/run/late.json`, text("the only one"));
    put(`${OLD}qa/report.html`, text("another"));
    const [asked, record] = [w.s3.opCount("DeleteObject"), w.moveRecord(ID)];
    expect((await again()).body).toMatchObject({ state: "done", step: "leftover" });
    expect(w.s3.opCount("DeleteObject")).toBe(asked);
    expect(w.moveRecord(ID)).toEqual(record);
    expect(w.live(NEW).length).toBeGreaterThan(5);
  });
});
