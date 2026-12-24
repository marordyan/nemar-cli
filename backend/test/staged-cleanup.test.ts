/**
 * The daily job that deletes a promoted dataset's staged copy (ADR 0194, #3323), over a dataset the Worker's
 * own promotion published (`helpers/promoted-dataset.ts`): real SQLite, real bytes with versions and locks at
 * a local S3, a real git-annex branch.
 *
 * CI TIER: unit-pure. Offline: a request to any host but 127.0.0.1 is answered 503 here, and is a failure.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type StagedRoot,
  StorageLocationError,
  promotionRoots,
  publicStorageRoot,
} from "../../shared/storage-location.js";
import type { StandinOp } from "../../test/scrub/helpers/s3-standin";
import { s3OptionsFromEnv } from "../src/services/s3";
import type { S3Io } from "../src/services/s3-object-copy";
import {
  CLEANUP_LIMITS,
  cleanStagedCopies,
  runStagedCleanup,
  stagedCleanupEnabled,
} from "../src/services/staged-cleanup";
import { type Standing, deleteStagedFile, whyNotDeletable } from "../src/services/staged-copy";
import type { Bindings } from "../src/types/bindings";
import { sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import {
  ADMIN_MAIL,
  BUCKET,
  DAY,
  type PromotedWorld,
  sha256Key,
  startPromotedWorld,
  text,
} from "./helpers/promoted-dataset";

const ID = "nm098765";
const ONE = text("a recording");
const DATA = `objects/${sha256Key(ONE)}`;
const WORM = "objects/WORM-s9-m17--notes.txt";
const FILES: Record<string, Uint8Array> = {
  [DATA]: ONE,
  [WORM]: text("no digest"),
  "version/v1.0.0.json": text("{}"),
  "zarr/a store/.zattrs+x": text("{ }"),
  "nemar-derivatives/run/file.json": text("[]"),
  "qa/report.html": text("<p>"),
  [`archives/${ID}_v1.0.0.zip`]: text("zip"),
};

let w: PromotedWorld;
let from: string;
let to: string;
let logged: string[];
const real = { log: console.log, warn: console.warn, error: console.error };

beforeEach(async () => {
  logged = [];
  for (const how of ["log", "warn", "error"] as const) {
    console[how] = (...words: unknown[]) => logged.push(words.map(String).join(" "));
  }
  w = startPromotedWorld();
  ({ from, to } = await w.promoted(ID, FILES));
  w.s3.log.length = 0;
});

afterEach(() => {
  Object.assign(console, real);
  const { strangers } = w;
  w.stop();
  expect(strangers).toEqual([]);
  // Whatever a test did, a key is never said where a log keeps it.
  expect(
    logged.filter((line) => /SHA256E|WORM-|URL-|v1\.0\.0|report\.html|\.\.\//.test(line)),
  ).toEqual([]);
});

const on = (extra: Partial<Bindings> = {}) => w.env({ PREPUBLISH_CLEANUP_ENABLED: "1", ...extra });
const run = (limits: Partial<typeof CLEANUP_LIMITS> = {}, env = on()) =>
  cleanStagedCopies(env, { ...CLEANUP_LIMITS, ...limits });
const record = (id = ID) => w.record(id);
/** The staged files that are still there, without the root. */
const staged = (root = from) =>
  w.s3
    .keys(BUCKET, root)
    .filter((key) => w.s3.current(BUCKET, key))
    .map((key) => key.slice(root.length));
const everything = [...Object.keys(FILES), "objects/annex-uuid"].sort();
const deletes = () => w.s3.log.filter((e) => e.op === "DeleteObject" || e.op === "DeleteObjects");
const writes = () =>
  w.s3.log.filter((e) => /^(Put|Copy|Create|Complete|Upload|Abort)/.test(e.op)).map((e) => e.op);
const mails = (calls: Parameters<typeof sendsTo>[0]) =>
  sendsTo(calls, ADMIN_MAIL).map((m) => JSON.stringify(m));
/** Run `fn` just before the next `op` but `skip` is handled. */
const beforeNext = (op: StandinOp, fn: () => void, skip = 0) =>
  w.s3.beforeOp(op, fn, w.s3.opCount(op) + 1 + skip);
const newDay = () => w.db.run("UPDATE audit_log SET timestamp = datetime(timestamp, '-2 days')");

/** The staged copy is whole, and the record does not say otherwise. */
function expectUntouched(): void {
  expect(deletes()).toEqual([]);
  expect(staged()).toEqual(everything);
  expect(record().source_deleted_at).toBeNull();
}

describe("a staged copy whose public files all answer for it", () => {
  test("goes, file by file, by plain deletes under its own root, and the end is recorded", async () => {
    // A neighbor that is staged itself, and one whose name begins the same way.
    w.s3.putObject(BUCKET, "prepublish/nm098766/objects/x", text("theirs"));
    w.s3.putObject(BUCKET, "prepublish/access-probe.txt", text("probe"));
    const published = w.s3.keys(BUCKET, to).map((key) => [key, w.read(key)]);

    expect(await run()).toMatchObject({ files: everything.length, ended: 1, kept: 0, failed: 0 });
    expect(staged()).toEqual([]);
    expect(record().source_deleted_at).toBeTruthy();
    expect(record()).toMatchObject({ cleanup_progress: null, cleanup_kept: null });

    expect(
      deletes()
        .map((e) => e.key)
        .sort(),
    ).toEqual(everything.map((name) => `${from}${name}`));
    // No version is removed: each file is a version under a marker.
    expect(deletes().every((e) => e.op === "DeleteObject" && !e.versionId && !e.bypass)).toBe(true);
    for (const name of everything) {
      expect(w.s3.versions(BUCKET, `${from}${name}`).map((v) => v.deleteMarker)).toEqual([
        false,
        true,
      ]);
    }
    expect(writes()).toEqual([]);
    expect(w.s3.keys(BUCKET, to).map((key) => [key, w.read(key)])).toEqual(published);
    expect(w.read("prepublish/nm098766/objects/x")).toBe("theirs");
    expect(w.read("prepublish/access-probe.txt")).toBe("probe");

    w.s3.log.length = 0;
    expect(await run()).toMatchObject({ files: 0, ended: 0 });
    expect(w.s3.log).toEqual([]);
  });

  test("one that is empty already, as after the owner's early end, is only recorded", async () => {
    for (const name of everything) w.s3.putDeleteMarker(BUCKET, `${from}${name}`);
    expect(await run()).toMatchObject({ files: 0, ended: 1 });
    expect(deletes()).toEqual([]);
    expect(record().source_deleted_at).toBeTruthy();
  });
});

describe("the dataset's own conditions", () => {
  const MISSING: ReadonlyArray<[string, string]> = [
    ["the row is prepublish", "UPDATE datasets SET storage_location = 'prepublish'"],
    ["the row is promoting", "UPDATE datasets SET storage_location = 'promoting'"],
    [
      "13 days and 23 hours",
      "UPDATE dataset_promotions SET finished_at = datetime('now', '-14 days', '+1 hour')",
    ],
    ["the promotion is not finished", "UPDATE dataset_promotions SET finished_at = NULL"],
    ["the late look is not done", "UPDATE dataset_promotions SET late_checked_at = NULL"],
    [
      "the late look kept files",
      `UPDATE dataset_promotions SET late_kept = '{"count":1,"files":[],"told":true}'`,
    ],
    ["there is no record", "DELETE FROM dataset_promotions"],
  ];

  test.each(MISSING)("%s: it has no turn", async (_name, sql) => {
    w.db.run(sql);
    expect(await run()).toMatchObject({ files: 0, ended: 0, failed: 0 });
    expect(w.s3.log).toEqual([]);
    expect(staged()).toEqual(everything);
  });

  test.each(MISSING)("%s once its turn has begun: nothing is deleted", async (_name, sql) => {
    // After the first look at the conditions and before the first delete.
    beforeNext("HeadObject", () => w.db.run(sql));
    expect(await run()).toMatchObject({ files: 0, ended: 0, failed: 1 });
    expect(deletes()).toEqual([]);
    expect(staged()).toEqual(everything);
  });

  test("they are read again before each group of files, and before the end is recorded", async () => {
    // More files than one group has.
    for (let i = 0; i < 60; i++) {
      const name = `zarr/chunk-${String(i).padStart(2, "0")}`;
      for (const root of [from, to]) w.s3.putObject(BUCKET, `${root}${name}`, text(`${i}`));
    }
    beforeNext("DeleteObject", () =>
      w.db.run("UPDATE dataset_promotions SET late_checked_at = NULL"),
    );
    expect(await run()).toMatchObject({ files: 50, ended: 0, failed: 1 });
    expect(deletes()).toHaveLength(50);

    w.db.run("UPDATE dataset_promotions SET late_checked_at = datetime('now')");
    // The last group goes, and then the branch turns out to name the staged place.
    const left = staged().length;
    beforeNext("DeleteObject", writeOldPlaceBack, left - 1);
    expect(await run()).toMatchObject({ files: left, ended: 0, movedBack: 1 });
    expect(staged()).toEqual([]);
    expect(record().source_deleted_at).toBeNull();
    expect(await run()).toMatchObject({ ended: 1 });
  });

  test("a location this code does not know is an error, not a yes", () => {
    const fine: Standing = {
      storage_location: "public",
      github_repo: `nemarDatasets/${ID}`,
      finished_at: "2026-01-01 00:00:00",
      grace_over: 1,
      late_checked_at: "2026-01-01 03:00:00",
      late_kept: null,
    };
    expect(whyNotDeletable(fine)).toBeNull();
    expect(() => whyNotDeletable({ ...fine, storage_location: "elsewhere" })).toThrow("unknown");
    // The early end leaves out the age and nothing else.
    expect(whyNotDeletable({ ...fine, grace_over: 0 }, true)).toBeNull();
    for (const other of [
      { storage_location: "prepublish" },
      { storage_location: "promoting" },
      { finished_at: null },
      { late_checked_at: null },
      { late_kept: "{}" },
    ]) {
      expect(whyNotDeletable({ ...fine, ...other }, true)).toBeString();
    }
    expect(whyNotDeletable(null, true)).toBeString();
  });
});

/** As an older CLI does: the staged place again, dated after the promotion's own line. */
const writeOldPlaceBack = () =>
  w.pushRemoteLine(ID, w.stagedLine(ID, Math.floor(Date.now() / 1000) + 5));

describe("origin's git-annex branch", () => {
  test("the old place written back: corrected, told, and the copy waits for the next run", async () => {
    writeOldPlaceBack();
    await withMailCapture(async (calls) => {
      expect(await run()).toMatchObject({ files: 0, movedBack: 1, failed: 0 });
      expect(mails(calls)).toHaveLength(1);
      expect(mails(calls)[0]).toContain(`The git-annex branch of ${ID}`);
    });
    expectUntouched();
    expect(w.recordedLog(ID).trim().split("\n").at(-1)).toContain(`fileprefix=${to}objects/`);
    expect(await run()).toMatchObject({ ended: 1, movedBack: 0 });
  });

  test("with the switch off it is not corrected, and nobody is mailed", async () => {
    writeOldPlaceBack();
    const before = w.recordedLog(ID);
    await withMailCapture(async (calls) => {
      expect(await run({}, w.env())).toMatchObject({ files: 0, movedBack: 1 });
      expect(mails(calls)).toEqual([]);
    });
    expect(w.recordedLog(ID)).toBe(before);
  });

  test("one that cannot be read, or names another remote: nothing is deleted, and it is told", async () => {
    w.annexBranchAway = true;
    await withMailCapture(async (calls) => {
      expect(await run()).toMatchObject({ files: 0, failed: 1 });
      expect(mails(calls)[0]).toContain("could not be cleaned up");
    });
    expectUntouched();
    w.annexBranchAway = false;
    w.pushRemoteLine(
      ID,
      w.stagedLine(ID, Math.floor(Date.now() / 1000)).replace("11111111", "99999999"),
    );
    expect(await run()).toMatchObject({ files: 0, failed: 1 });
    expectUntouched();
  }, 60_000);

  test("a public marker that is gone: nothing is deleted", async () => {
    w.s3.putDeleteMarker(BUCKET, `${to}objects/annex-uuid`);
    expect(await run()).toMatchObject({ files: 0, failed: 1 });
    expectUntouched();
  });
});

describe("a staged file its public one does not answer for", () => {
  const VERSION = "version/v1.0.0.json";
  const publicVersion = (name: string) => w.s3.current(BUCKET, `${to}${name}`);
  const put = (name: string, data: string, daysAgo: number) => {
    w.s3.putObject(BUCKET, `${to}${name}`, text(data));
    w.date(`${to}${name}`, Date.now() - daysAgo * DAY);
  };
  /** Another object of the same key at the public root, locked as the real one was. */
  const putLocked = (name: string, data: string) => {
    const until = new Date();
    until.setFullYear(until.getFullYear() + 100);
    w.s3.putObject(BUCKET, `${to}${name}`, text(data), {
      lockMode: "GOVERNANCE",
      lockUntil: until,
    });
  };
  /** Leave S3 nothing to say of an object's bytes: no whole checksum, and the ETag of an upload in parts. */
  const blind = (key: string) => {
    const object = w.s3.current(BUCKET, key) as { crc64?: string; etag: string };
    object.crc64 = undefined;
    object.etag = `"${"ab".repeat(16)}-2"`;
  };

  const CASES: ReadonlyArray<[string, string, string, () => void]> = [
    [
      "a data file with none",
      DATA,
      "missing",
      () => w.s3.dropVersion(BUCKET, `${to}${DATA}`, publicVersion(DATA)?.versionId as string),
    ],
    [
      "a data file whose public one was deleted",
      DATA,
      "missing",
      () => w.s3.putDeleteMarker(BUCKET, `${to}${DATA}`),
    ],
    [
      "a data file of another size, newer and locked",
      DATA,
      "differs",
      () => putLocked(DATA, "a recording!"),
    ],
    [
      "a data file with other bytes, newer and locked",
      DATA,
      "differs",
      () => putLocked(DATA, "A RECORDING"),
    ],
    [
      "a data file without a digest and with other bytes",
      WORM,
      "differs",
      () => putLocked(WORM, "NO DIGEST"),
    ],
    [
      "a data file without a lock",
      DATA,
      "unlocked",
      () => w.s3.clearLock(BUCKET, `${to}${DATA}`, publicVersion(DATA)?.versionId as string),
    ],
    [
      "a data file whose lock ends in a year",
      DATA,
      "unlocked",
      () =>
        w.s3.setLock(
          BUCKET,
          `${to}${DATA}`,
          publicVersion(DATA)?.versionId as string,
          "GOVERNANCE",
          new Date(Date.now() + 365 * DAY),
        ),
    ],
    [
      "the marker without a lock",
      "objects/annex-uuid",
      "unlocked",
      () =>
        w.s3.clearLock(
          BUCKET,
          `${to}objects/annex-uuid`,
          publicVersion("objects/annex-uuid")?.versionId as string,
        ),
    ],
    ["a data file nothing can be compared of", WORM, "unverified", () => blind(`${to}${WORM}`)],
    [
      "another file with none",
      VERSION,
      "missing",
      () =>
        w.s3.dropVersion(BUCKET, `${to}${VERSION}`, publicVersion(VERSION)?.versionId as string),
    ],
    [
      "another file whose public one was deleted",
      VERSION,
      "missing",
      () => w.s3.putDeleteMarker(BUCKET, `${to}${VERSION}`),
    ],
    [
      "another size from before the promotion ended",
      VERSION,
      "differs",
      () => put(VERSION, "{   }", 16),
    ],
    [
      "other bytes from before the promotion ended",
      VERSION,
      "differs",
      () => put(VERSION, "[]", 16),
    ],
    [
      "a public one made anew, and a staged one written after that",
      VERSION,
      "differs",
      () => {
        put(VERSION, "[1]", 10);
        w.date(`${from}${VERSION}`, Date.now() - 9 * DAY);
      },
    ],
    [
      "a data file of another size that nothing can be compared of",
      WORM,
      "differs",
      () => {
        putLocked(WORM, "no digest!");
        blind(`${to}${WORM}`);
      },
    ],
    [
      "another file of another size that nothing can be compared of, newer than the staged one",
      VERSION,
      "differs",
      () => {
        put(VERSION, "{   }", 16);
        blind(`${to}${VERSION}`);
      },
    ],
    [
      "a file in a folder nobody knows",
      "strange/file",
      "missing",
      () => w.s3.putObject(BUCKET, `${from}strange/file`, text("?")),
    ],
  ];

  test.each(CASES)(
    "%s: it stays, the others go, and it is told once",
    async (_n, name, because, spoil) => {
      spoil();
      const others = everything.filter((other) => other !== name);
      await withMailCapture(async (calls) => {
        expect(await run()).toMatchObject({ files: others.length, kept: 1, ended: 0, failed: 0 });
        const [mail, ...more] = mails(calls);
        expect(more).toEqual([]);
        expect(mail).toContain(`${from}${name}`);
      });
      expect(staged()).toEqual([name]);
      expect(record()).toMatchObject({ source_deleted_at: null, cleanup_progress: null });
      expect(JSON.parse(record().cleanup_kept as string)).toMatchObject({
        count: 1,
        files: [{ key: `${from}${name}`, public: because }],
        told: true,
      });
      // The next days: looked at again, not deleted, and nobody is mailed again.
      newDay();
      await withMailCapture(async (calls) => {
        expect(await run()).toMatchObject({ files: 0, kept: 1, ended: 0 });
        expect(mails(calls)).toEqual([]);
      });
      expect(staged()).toEqual([name]);
      // Settled in the bucket by a person, and the job goes on by itself.
      w.s3.putDeleteMarker(BUCKET, `${from}${name}`);
      expect(await run()).toMatchObject({ files: 0, kept: 0, ended: 1 });
      expect(record().cleanup_kept).toBeNull();
    },
  );

  test("another file made anew after the promotion counts, whatever it holds", async () => {
    put(VERSION, '{"made":"by the publication"}', 14);
    put("zarr/a store/.zattrs+x", "[ ]", 1);
    expect(await run()).toMatchObject({ kept: 0, ended: 1 });
    expect(w.read(`${to}${VERSION}`)).toBe('{"made":"by the publication"}');
  });

  test("a public file written in the second the promotion ended is held against the staged one", async () => {
    const ended = Date.parse(`${(record().finished_at as string).replace(" ", "T")}Z`);
    put(VERSION, "[]", 1);
    w.date(`${to}${VERSION}`, ended + 999);
    expect(await run()).toMatchObject({ kept: 1 });
    w.date(`${to}${VERSION}`, ended + 1000);
    expect(await run()).toMatchObject({ kept: 0, ended: 1 });
  });

  test("another file nothing can be compared of counts when it is newer, as a copy is", async () => {
    blind(`${from}${VERSION}`);
    blind(`${to}${VERSION}`);
    w.date(`${to}${VERSION}`, Date.now() - 21 * DAY);
    expect(await run()).toMatchObject({ kept: 1, ended: 0 });
    w.date(`${to}${VERSION}`, Date.now() - 16 * DAY);
    expect(await run()).toMatchObject({ kept: 0, ended: 1 });
  });

  test("a mail that was not delivered is tried again", async () => {
    w.s3.putDeleteMarker(BUCKET, `${to}${VERSION}`);
    await run({}, on({ DEV_ADMIN_NOTIFICATIONS: "" }));
    expect(JSON.parse(record().cleanup_kept as string).told).toBe(false);
    await withMailCapture(async (calls) => {
      await run();
      expect(mails(calls)).toHaveLength(1);
    });
  });
});

describe("a staged file with a name NEMAR stores nothing under", () => {
  const THEIRS = `nm098700/${DATA}`;
  /** Everything the bucket was asked about a key outside the two roots, the listings apart. */
  const elsewhere = () =>
    w.s3.log.filter(
      (e) => e.op !== "ListObjectsV2" && !e.key.startsWith(from) && !e.key.startsWith(to),
    );

  test.each([
    `archives/../../../${THEIRS}`,
    `archives/${ID}_v1.0.0.zip/../../../../${THEIRS}`,
    `zarr/../../../${THEIRS}`,
    `${DATA}/../../../../${THEIRS}`,
    "zarr/./x",
    "zarr/%2e%2e/x",
    "objects/notes.txt",
    `${DATA}/x`,
    "archives/notes.txt",
    "archives/v1.0.zip",
    "archives/nm098766_v1.0.0.zip",
    "archives/old/v1.0.0.zip",
  ])("%s: it stays and is told, the others go, and nothing else is touched", async (name) => {
    // The same bytes, and so the same ETag.
    w.s3.putObject(BUCKET, THEIRS, ONE);
    w.s3.putObject(BUCKET, `${from}${name}`, ONE);
    w.date(`${from}${name}`, Date.now() - 20 * DAY);
    await withMailCapture(async (calls) => {
      expect(await run()).toMatchObject({
        files: everything.length,
        kept: 1,
        ended: 0,
        failed: 0,
      });
      expect(mails(calls)[0]).toContain("NEMAR stores no file under such a name");
    });
    expect(elsewhere()).toEqual([]);
    expect(w.s3.versions(BUCKET, THEIRS)).toHaveLength(1);
    expect(staged()).toEqual([name]);
    expect(JSON.parse(record().cleanup_kept as string).files).toMatchObject([
      { key: `${from}${name}`, public: "unexpected" },
    ]);
  });

  test("both names an archive has are deleted", async () => {
    w.s3.putObject(BUCKET, `${from}archives/v1.0.0.zip`, text("zip"));
    w.s3.putObject(BUCKET, `${from}archives/${ID}_v2.0.0-rc1.zip`, text("zip"));
    expect(await run()).toMatchObject({ files: everything.length + 2, kept: 0, ended: 1 });
  });

  test.each(["VURL--http://example.org/x/../y/b.edf", "URL-s11--http://example.org/%2e%2e/b.edf"])(
    "%s may be a data file: it stays, and the mail says not to remove it",
    async (key) => {
      w.s3.putObject(BUCKET, `${from}objects/${key}`, ONE);
      await withMailCapture(async (calls) => {
        expect(await run()).toMatchObject({
          files: everything.length,
          kept: 1,
          ended: 0,
          failed: 0,
        });
        expect(mails(calls)[0]).toContain("do not remove it");
        expect(mails(calls)[0]).not.toContain("NEMAR stores no file under such a name");
      });
      expect(JSON.parse(record().cleanup_kept as string).files).toMatchObject([
        { public: "unaddressable" },
      ]);
      expect(elsewhere()).toEqual([]);
      expect(staged()).toEqual([`objects/${key}`]);
    },
  );
});

describe("data files whose keys have slashes, and no digest", () => {
  const OTHER_ID = "nm098766";
  const KEYS = [
    "objects/URL-s4--http://127.0.0.1:62958/e/f.edf",
    "objects/VURL--http://example.org/d//b.edf",
    "objects/WORM-s4-m1797927853--sub/deep,32dir/a%b.edf",
    "objects/XTEST-s4--a/b",
  ];
  let own: { from: string; to: string };
  beforeEach(async () => {
    // Out of the way, so that every count below is about the other dataset.
    w.db.run("UPDATE dataset_promotions SET source_deleted_at = datetime('now')");
    own = await w.promoted(OTHER_ID, Object.fromEntries(KEYS.map((key) => [key, text("four")])));
    w.s3.log.length = 0;
  });

  test("promoted, each is answered for by its public copy, and goes", async () => {
    expect(await run()).toMatchObject({ files: KEYS.length + 1, kept: 0, ended: 1, failed: 0 });
    expect(staged(own.from)).toEqual([]);
    for (const key of KEYS) expect(w.read(`${own.to}${key}`)).toBe("four");
  });

  const changes: ReadonlyArray<[string, string, (key: string) => void]> = [
    ["is not there", "missing", (key) => w.s3.putDeleteMarker(BUCKET, key)],
    [
      "has other bytes of the same length",
      "differs",
      (key) => {
        const until = new Date();
        until.setFullYear(until.getFullYear() + 100);
        w.s3.putObject(BUCKET, key, text("FOUR"), { lockMode: "GOVERNANCE", lockUntil: until });
      },
    ],
    [
      "has no lock",
      "unlocked",
      (key) => w.s3.clearLock(BUCKET, key, w.s3.current(BUCKET, key)?.versionId as string),
    ],
    [
      "has nothing to be compared by",
      "unverified",
      (key) => {
        const object = w.s3.current(BUCKET, key) as { crc64?: string; etag: string };
        object.crc64 = undefined;
        object.etag = `"${"ab".repeat(16)}-2"`;
      },
    ],
  ];
  test.each(changes)("one whose public copy %s stays", async (_name, because, change) => {
    for (const key of KEYS) change(`${own.to}${key}`);
    expect(await run()).toMatchObject({ files: 1, kept: 1, ended: 0, failed: 0 });
    expect(staged(own.from)).toEqual(KEYS);
    expect(JSON.parse(record(OTHER_ID).cleanup_kept as string).files).toMatchObject(
      KEYS.map((key) => ({ key: `${own.from}${key}`, public: because })),
    );
  });
});

describe("a file that changes while it is looked at", () => {
  test("a public file that goes while another group is deleted: its staged one stays", async () => {
    // Ordinary uploads: one ETag at both places, so that nothing but the listing says it is there.
    const names = Array.from({ length: 80 }, (_, i) => `zarr/chunk-${String(i).padStart(2, "0")}`);
    for (const [i, name] of names.entries()) {
      for (const root of [from, to]) w.s3.putObject(BUCKET, `${root}${name}`, text(`${i}`));
      w.date(`${from}${name}`, Date.now() - 20 * DAY);
      w.date(`${to}${name}`, Date.now() - 16 * DAY);
    }
    const last = names.at(-1) as string;
    beforeNext("DeleteObject", () => w.s3.putDeleteMarker(BUCKET, `${to}${last}`));
    expect(await run()).toMatchObject({ files: everything.length + 79, kept: 1, ended: 0 });
    expect(staged()).toEqual([last]);
    expect(record().source_deleted_at).toBeNull();
  });

  test.each([
    ["a data file", WORM, "deleted"],
    ["a data file", WORM, "written again"],
    ["another file", "version/v1.0.0.json", "deleted"],
    ["another file", "version/v1.0.0.json", "written again"],
  ])(
    "%s, %s, that is %s before it is judged: nothing is said of its public one",
    async (_n, name, how) => {
      // Without ETags that are MD5s, so that the staged one has to be asked for.
      for (const root of [from, to]) {
        const object = w.s3.current(BUCKET, `${root}${name}`) as { etag: string };
        object.etag = `"${"ab".repeat(16)}-2"`;
      }
      for (const other of everything) {
        if (other !== name) w.s3.putDeleteMarker(BUCKET, `${from}${other}`);
      }
      // The public one is asked for first.
      beforeNext("HeadObject", () => {
        if (how === "deleted") w.s3.putDeleteMarker(BUCKET, `${from}${name}`);
        else w.s3.putObject(BUCKET, `${from}${name}`, text("something else"));
      });
      await withMailCapture(async (calls) => {
        const ended = how === "deleted" ? 1 : 0;
        expect(await run()).toMatchObject({ files: 0, kept: 0, failed: 0, ended });
        expect(mails(calls)).toEqual([]);
      });
      expect(record().cleanup_kept).toBeNull();
      expect(deletes()).toEqual([]);
    },
  );

  test("written again before its delete: it stays, and the next run looks at what it is now", async () => {
    beforeNext("DeleteObject", () =>
      w.s3.putObject(BUCKET, `${from}version/v1.0.0.json`, text("a later one")),
    );
    expect(await run({ inFlight: 1 })).toMatchObject({
      files: everything.length - 1,
      ended: 0,
      unfinished: 1,
    });
    expect(w.read(`${from}version/v1.0.0.json`)).toBe("a later one");
    expect(await run()).toMatchObject({ files: 0, kept: 1, ended: 0 });
    expect(w.read(`${from}version/v1.0.0.json`)).toBe("a later one");
  });

  test.each([
    ["a data file", DATA],
    ["another file", "version/v1.0.0.json"],
  ])("%s whose public one is deleted after it was listed: it stays", async (_n, name) => {
    for (const root of [from, to]) {
      // No ETag that is an MD5, so the two are asked for.
      const object = w.s3.current(BUCKET, `${root}${name}`) as { etag: string };
      object.etag = `"${"ab".repeat(16)}-2"`;
    }
    // Every other file that needs a HEAD is gone, so the next one is about this.
    for (const other of [DATA, WORM, "objects/annex-uuid"]) {
      if (other !== name) w.s3.putDeleteMarker(BUCKET, `${from}${other}`);
    }
    beforeNext("HeadObject", () => w.s3.putDeleteMarker(BUCKET, `${to}${name}`));
    expect(await run({ inFlight: 1 })).toMatchObject({ kept: 1, ended: 0, failed: 0 });
    expect(staged()).toEqual([name]);
    expect(JSON.parse(record().cleanup_kept as string).files[0].public).toBe("missing");
  });

  test("one that arrives behind the pass keeps the end from being recorded", async () => {
    beforeNext(
      "DeleteObject",
      () => w.s3.putObject(BUCKET, `${from}archives/v9.9.9.zip`, text("?")),
      5,
    );
    expect(await run({ inFlight: 1 })).toMatchObject({ ended: 0, unfinished: 1 });
    expect(record().source_deleted_at).toBeNull();
    expect(await run()).toMatchObject({ files: 1, ended: 1 });
  });
});

describe("a run that is cut off", () => {
  test("goes on the next day, and a kept file from the first day is not forgotten", async () => {
    for (let i = 0; i < 120; i++) {
      const name = `zarr/chunk-${String(i).padStart(3, "0")}`;
      for (const root of [from, to]) w.s3.putObject(BUCKET, `${root}${name}`, text(`${i}`));
    }
    // Among the first files in key order.
    w.s3.putDeleteMarker(BUCKET, `${to}nemar-derivatives/run/file.json`);
    let runs = 1;
    for (; runs < 20; runs++) {
      const result = await run({ requests: 1 });
      expect(result.failed).toBe(0);
      if (result.unfinished === 0) break;
      expect(record().source_deleted_at).toBeNull();
      expect(JSON.parse(record().cleanup_progress as string).kept.count).toBe(1);
    }
    expect(runs).toBe(3);
    expect(staged()).toEqual(["nemar-derivatives/run/file.json"]);
    expect(JSON.parse(record().cleanup_kept as string).count).toBe(1);
  });

  test.each<[string, StandinOp, number]>([
    ["a delete S3 refuses", "DeleteObject", 3],
    ["a public file that cannot be read", "HeadObject", 1],
    ["the staged listing", "ListObjectsV2", 1],
    ["the public listing", "ListObjectsV2", 2],
    ["the last listing, which would show that nothing is left", "ListObjectsV2", 4],
  ])(
    "%s: it is told, nothing is recorded as ended, and the next run ends it",
    async (_n, op, after) => {
      // Once: a failure that lasts would be found by a later request, whatever became of this one.
      w.s3.inject(op, { code: "AccessDenied", status: 403, after, times: 1 });
      await withMailCapture(async (calls) => {
        expect(await run({ inFlight: 1 })).toMatchObject({ failed: 1, ended: 0 });
        expect(mails(calls)[0]).toContain(`the staged copy of ${ID} could not be cleaned up`);
      });
      expect(record().source_deleted_at).toBeNull();
      // Whatever went had a public file with the same bytes.
      for (const { key } of deletes().filter((e) => e.status === 204)) {
        if (!key.includes("/archives/"))
          expect(w.read(`${to}${key.slice(from.length)}`)).not.toBeNull();
      }
      w.s3.clearFaults();
      expect(await run()).toMatchObject({ failed: 0, ended: 1 });
      expect(staged()).toEqual([]);
    },
  );

  test("a dataset that fails, and ones that wait for a person, do not take the turn of the others", async () => {
    w.db.run("UPDATE dataset_promotions SET cleanup_tried_at = datetime('now', '-1 hour')");
    w.s3.putDeleteMarker(BUCKET, `${to}objects/annex-uuid`);
    for (let i = 0; i < 10; i++) {
      const { to: there } = await w.promoted(`nm0987${40 + i}`, { "qa/a": text("a") });
      w.s3.putDeleteMarker(BUCKET, `${there}qa/a`);
    }
    await w.promoted("nm098750", { "qa/a": text("a") });
    w.db.run(
      "UPDATE dataset_promotions SET finished_at = datetime('now', '-14 days', '-1 minutes') WHERE dataset_id = 'nm098750'",
    );
    expect(await run()).toMatchObject({ kept: 10, ended: 0, failed: 0 });
    expect(await run()).toMatchObject({ ended: 1, failed: 1, kept: 8 });
  }, 60_000);
});

describe("the owner's switch", () => {
  test.each([undefined, "", "0", "true", "yes", "on", "01", "1 ", " 1", "2"])(
    "%p is off",
    (value) => {
      expect(stagedCleanupEnabled({ PREPUBLISH_CLEANUP_ENABLED: value })).toBe(false);
    },
  );

  test("off: it counts what it would delete, says so, and changes nothing but its own record", async () => {
    w.s3.putDeleteMarker(BUCKET, `${to}qa/report.html`);
    const log = w.recordedLog(ID);
    await withMailCapture(async (calls) => {
      expect(await run({}, w.env({ PREPUBLISH_CLEANUP_ENABLED: "true" }))).toMatchObject({
        deleting: false,
        files: everything.length - 1,
        counted: 1,
        kept: 1,
        ended: 0,
      });
      expect(mails(calls)).toEqual([]);
    });
    expectUntouched();
    expect(writes()).toEqual([]);
    expect(w.recordedLog(ID)).toBe(log);
    expect(JSON.parse(record().cleanup_counted as string)).toMatchObject({
      files: everything.length - 1,
      kept: { count: 1, files: [{ key: `${from}qa/report.html`, public: "missing" }] },
    });
    expect(record().cleanup_kept).toBeNull();
    expect(logged.join("\n")).toContain(`${ID}: the switch is off; ${everything.length - 1} files`);
  });

  test("turned on after a count that was cut off, it begins at the start", async () => {
    for (let i = 0; i < 60; i++) {
      const name = `archives/${ID}_v0.0.${i}.zip`;
      w.s3.putObject(BUCKET, `${from}${name}`, text("zip"));
    }
    expect(await run({ requests: 1 }, w.env())).toMatchObject({ unfinished: 1, files: 50 });
    expectUntouchedBut60();
    expect(await run()).toMatchObject({ files: everything.length + 60, ended: 1 });
    expect(staged()).toEqual([]);
  });
  const expectUntouchedBut60 = () => {
    expect(deletes()).toEqual([]);
    expect(staged()).toHaveLength(everything.length + 60);
  };
});

describe("the fences", () => {
  test.each(["test", "development", "staging", "", "Production", undefined])(
    "in %p it does nothing, whatever the switch says",
    async (environment) => {
      const env = on({ ENVIRONMENT: environment as Bindings["ENVIRONMENT"] });
      expect(await runStagedCleanup(env)).toMatchObject({ skipped: true, files: 0 });
      expect(w.s3.log).toEqual([]);
      expectUntouched();
    },
  );

  test("the delete refuses every key but one of a staged copy, before any request", async () => {
    const io: S3Io = { options: s3OptionsFromEnv(w.env()), onRequest: () => {} };
    const file = (key: string) => ({ key, etag: w.s3.current(BUCKET, key)?.etag ?? "" });
    const { source } = promotionRoots(ID);
    // The type refuses the public root; a cast does not get past the check.
    const cast = publicStorageRoot(ID) as unknown as StagedRoot;
    for (const [root, key] of [
      [cast, `${to}${DATA}`],
      [cast, `${from}${DATA}`],
      [source, `${to}${DATA}`],
      [source, `prepublish/nm098766/${DATA}`],
      [source, "prepublish/access-probe.txt"],
      // Under the root as text, and another dataset's as a path.
      [source, `${from}archives/../../../nm098700/${DATA}`],
      [source, `${from}${DATA}/../../../nm098700/${DATA}`],
      [source, `${from}zarr/../../nm098700/x`],
      [source, `${from}zarr/%2e%2E/x`],
      [source, `${from}zarr/.%2e/x`],
      [source, `${from}zarr/./x`],
      [source, `${from}..`],
      ["prepublish/" as StagedRoot, `${from}${DATA}`],
      ["" as StagedRoot, `${from}${DATA}`],
    ] as const) {
      // By the check itself, and not by what the request would run into after it.
      await expect(deleteStagedFile(io, root, file(key))).rejects.toThrow(StorageLocationError);
    }
    expect(w.s3.log).toEqual([]);
    expect(await deleteStagedFile(io, source, file(`${from}${DATA}`))).toBe(true);
    expect(await deleteStagedFile(io, source, { key: `${from}${WORM}`, etag: '"other"' })).toBe(
      false,
    );
    expect(w.read(`${from}${WORM}`)).toBe("no digest");
  });
});
