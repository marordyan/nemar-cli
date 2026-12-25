/**
 * The move of a private dataset to `prepublish/` with its files copied in lanes (ADR 0195, #3343), driven through the
 * admin route and the Worker's `queue()` over the world of `helpers/moving-dataset.ts`. After every request the
 * Worker makes, it is asked whether a stranger could read any file of the dataset.
 *
 * `dataset-migration.test.ts` has the same move without the queue, and every rule about one file and one step;
 * `copy-lanes.test.ts` has the lanes themselves, by a publication.
 *
 * CI TIER: unit-pure. Offline: a request to any other host answers 503 here, and is a failure.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type StorageRoot, annexMarkerKey } from "../../shared/storage-location.js";
import { deleteDatasetCascade } from "../src/services/deletion";
import { copiesOf } from "../src/services/migration-record";
import { COPY_LIMITS } from "../src/services/promotion-copy";
import { partSizeFor } from "../src/services/s3-object-copy";
import { sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { failingD1, interceptingD1 } from "./helpers/d1";
import type { Waiting } from "./helpers/driven-queue";
import { type Answer, type MovingWorld, startMovingWorld } from "./helpers/moving-dataset";
import { ADMIN_MAIL, BUCKET, sha256Key, text } from "./helpers/promoted-dataset";

const ID = "nm098702";
const MIB = 1024 ** 2;
const OLD = `${ID}/`;
const NEW = `prepublish/${ID}/`;
const marker = (root: string) => annexMarkerKey(root as StorageRoot);
const dataFile = (words: string) => `objects/${sha256Key(text(words))}`;
const many = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [dataFile(`file ${i}`), text(`file ${i}`)]),
  );
const FILES: Record<string, Uint8Array> = {
  ...many(5),
  "objects/WORM-s9-m17--sub-01/eeg/notes.txt": text("no digest"),
  "version/v0.1.0.json": text('{"a":1}'),
  "zarr/a store/.zattrs+x": text("{ }"),
  "nemar-derivatives/run/file.json": text("{}"),
  "qa/report.html": text("<p>"),
};

let w: MovingWorld;
let before: Map<string, string>;
let logged: string[];
const real = { log: console.log, error: console.error, warn: console.warn };

beforeEach(async () => {
  logged = [];
  for (const level of ["log", "error", "warn"] as const) {
    console[level] = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  }
  w = await startMovingWorld();
  w.bound = true;
  w.limits = {
    singleCopyMaxBytes: 6 * MIB,
    partBytes: 5 * MIB,
    lanes: { files: 3, waitMs: 0, pollMs: 1, retryMs: 1 },
  };
});
afterEach(() => {
  const { exposed, strangers } = w;
  w.stop();
  Object.assign(console, real);
  expect(exposed).toEqual([]);
  expect(strangers).toEqual([]);
});

const state = (answer: Answer) => answer.body.state;
const rollback = () => w.move(ID, { action: "rollback" });
const at = (key: string) => w.s3.current(BUCKET, key);
const put = (key: string, data: Uint8Array) => w.s3.putObject(BUCKET, key, data);
const contents = (root: string) =>
  new Map(w.live(root).map((key) => [key.slice(root.length), w.read(key) as string]));
const drain = (atOnce = 4) => w.queue.drain(w.bindings(), { atOnce });
const passesOver = () => logged.filter((line) => /: move copy pass \d+ over/.test(line));
const copies = (path: string) =>
  w.s3.calls("CopyObject").filter((c) => c.key === `${NEW}${path}` && c.status === 200);
/** The files whose bytes at the old place are recorded as having been at the new one. */
const remembered = () =>
  w.db
    .query<{ name: string; etag: string }, []>("SELECT name, etag FROM dataset_migration_copies")
    .all();

function legacy(files = FILES): void {
  w.legacy(ID, files);
  before = contents(OLD);
}
/** Begun, and the first wait is over. */
async function begun(files = FILES): Promise<void> {
  legacy(files);
  expect(state(await w.move(ID))).toBe("waiting");
  w.later(ID, 3);
}
/** The first call of the copying: the lanes are on the queue. */
async function toLanes(files = FILES): Promise<void> {
  await begun(files);
  const answer = await w.move(ID);
  expect(answer.body, JSON.stringify(answer.body)).toMatchObject({ state: "more", step: "copy" });
  expect(w.queue.waiting.length).toBeGreaterThan(3);
}
/** Call as the CLI does while the answer is `more`, delivering in between. */
async function through(atOnce = 4): Promise<Answer> {
  for (let calls = 0; calls < 60; calls++) {
    const answer = await w.move(ID);
    if (state(answer) !== "more") return answer;
    await drain(atOnce);
  }
  throw new Error("it did not end");
}
/** Take the message of the lane that has the first keys of `folder` off the queue. */
function messageFor(folder: string): Waiting {
  const lane = w.lanes(ID).find((l) => l.folder === folder && l.after_key === null)?.lane;
  const i = w.queue.waiting.findIndex((m) => (m.body as { lane: number }).lane === lane);
  return w.queue.waiting.splice(i, 1)[0] as Waiting;
}
/** The dataset is at the new place, with every byte, and the old one is untouched. */
function expectCopied(files = before): void {
  expect(w.where(ID)).toEqual({ storage_location: "prepublish", visibility: "private" });
  expect(contents(NEW)).toEqual(files);
  expect(contents(OLD)).toEqual(files);
  expect(w.recordedLog(ID)).toContain(`fileprefix=${NEW}objects/`);
  expect(w.s3.opCount("PutObjectRetention")).toBe(0);
  expect(w.s3.opCount("DeleteObject")).toBe(0);
  expect([w.run(ID), w.lanes(ID)]).toEqual([null, []]);
  expect(w.moveRecord(ID)).toMatchObject({ progress: null, multipart: null, lease: null });
  expect(w.hasEntry(ID)).toBe(true);
}
/** As if two minutes had passed for whatever was cut off. */
function timePasses(): void {
  for (const message of w.queue.waiting) message.delaySeconds = 0;
  w.db.run("UPDATE copy_lanes SET lease_until = datetime(lease_until, '-3 minutes')");
  w.db.run("UPDATE copy_lanes SET moved_at = datetime(moved_at, '-3 minutes')");
  w.db.run(
    "UPDATE copy_runs SET sent_at = datetime(sent_at, '-3 minutes'), pass_started_at = datetime(pass_started_at, '-3 minutes')",
  );
}

describe("a move in lanes", () => {
  test("to its end: two large files in two lanes at once, nothing locked, every file remembered", async () => {
    legacy();
    for (const byte of [7, 8]) {
      const large = new Uint8Array(12 * MIB).fill(byte);
      put(`${OLD}objects/${sha256Key(large)}`, large);
    }
    // One lane for each large file.
    w.limits = { ...w.limits, lanes: { ...w.limits.lanes, bytes: 11 * MIB } };
    before = contents(OLD);
    expect(state(await w.move(ID))).toBe("waiting");
    w.later(ID, 3);
    expect((await w.move(ID)).body).toMatchObject({ state: "more", step: "copy" });
    expect(w.run(ID)).toMatchObject({
      kind: "move",
      stage: "copy",
      run_id: w.moveRecord(ID).run_id,
    });
    // Nothing but the marker is copied by the command, which goes first.
    expect(w.s3.calls("CopyObject").map(({ key }) => key)).toEqual([marker(NEW)]);

    // Both have their parts, and neither is put together before the other has come that far.
    w.s3.holdNext("CompleteMultipartUpload", 60_000, 2);
    const all = drain(8);
    while (w.s3.holding() < 2) await Bun.sleep(1);
    expect(w.lanes(ID).filter((l) => l.multipart !== null)).toHaveLength(2);
    w.s3.releaseHolds();
    await all;
    expect(passesOver()).toHaveLength(2);
    // The lanes change no row of the dataset: that is the command's.
    expect(w.where(ID).storage_location).toBe("migrating");
    const old = w.live(OLD).filter((key) => key !== marker(OLD));
    expect(new Map(remembered().map(({ name, etag }) => [name, etag]))).toEqual(
      new Map(old.map((key) => [key.slice(OLD.length), at(key)?.etag as string])),
    );

    const moved = await w.move(ID);
    expect(moved.body, JSON.stringify(moved.body)).toMatchObject({
      state: "waiting",
      step: "clear",
      progress: { files: before.size - 1 },
    });
    expectCopied();
    expect(w.live(NEW).filter((key) => at(key)?.lock)).toEqual([]);
    for (const key of w.live(NEW)) expect(w.s3.versions(BUCKET, key), key).toHaveLength(1);
    expect(w.db.query("SELECT COUNT(*) AS n FROM dataset_promotions").get()).toEqual({ n: 0 });

    w.later(ID, 8);
    await w.drive(ID, (answer) => state(answer) === "done");
    expect(contents(NEW)).toEqual(before);
    expect(w.live(OLD)).toEqual([]);
    expect(w.hasEntry(ID)).toBe(false);
    expect(w.audits(ID)).toEqual(["begun", "moved", "clearing", "emptied", "entry_dropped"]);
  });

  test("a small one is copied in the command's own call", async () => {
    w.limits = { ...w.limits, lanes: { ...w.limits.lanes, files: 100 } };
    await begun();
    expect(state(await w.move(ID))).toBe("waiting");
    expect(w.queue.sent).toEqual([]);
    expectCopied();
  });

  test("the queue is taken away on the way: the command does the rest itself", async () => {
    await toLanes();
    await w.queue.deliver(messageFor("objects"), w.bindings());
    w.bound = false;
    w.queue.waiting.length = 0;
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });

  test("a run that ended more than ten minutes ago is looked at once more", async () => {
    await toLanes();
    await drain();
    expect(w.run(ID)?.done_at).not.toBeNull();
    const late = dataFile("arrived late");
    put(`${OLD}${late}`, text("arrived late"));
    before = contents(OLD);
    w.db.run("UPDATE copy_runs SET done_at = datetime('now', '-11 minutes')");
    expect(state(await w.move(ID))).toBe("more");
    expect(w.where(ID).storage_location).toBe("migrating");
    expect(state(await through())).toBe("waiting");
    expect(copies(late)).toHaveLength(1);
    expectCopied();
  });
});

test("the largest files are copied in parts that S3 takes, and few enough of them", () => {
  for (const size of [711e9, 5e12]) {
    const part = partSizeFor(size, COPY_LIMITS.partBytes);
    expect(part).toBeLessThanOrEqual(5 * 1024 ** 3);
    expect(Math.ceil(size / part)).toBeLessThanOrEqual(10_000);
  }
});

describe("what a lane may do", () => {
  test("nothing is written while a stranger could read the new place, and it goes on when that is over", async () => {
    await toLanes();
    const policy = w.policy();
    const open = w.policy();
    const statement = open.Statement[0] as { NotResource: string[] };
    statement.NotResource = statement.NotResource.filter((arn) => !arn.includes("/prepublish/"));
    expect(statement.NotResource).not.toEqual(
      (policy.Statement[0] as { NotResource: string[] }).NotResource,
    );
    w.s3.setBucketPolicy(open);
    await withMailCapture(async (calls) => {
      await drain();
      // Once, by however many lanes found it.
      const mails = sendsTo(calls, ADMIN_MAIL);
      expect(mails).toHaveLength(1);
      expect(JSON.stringify(mails)).toContain("prepublish/");
    });
    // The marker was there before, and is all that a stranger could have read.
    expect(new Set(w.exposed)).toEqual(new Set([marker(NEW)]));
    w.exposed.length = 0;
    expect(w.live(NEW)).toEqual([marker(NEW)]);
    w.s3.setBucketPolicy(policy);
    // It does not pass by itself, and is told once.
    const told = await w.move(ID);
    expect(told).toMatchObject({ status: 409, body: { code: "migration_stopped", step: "copy" } });
    expect(told.body.error).toContain("does not exclude prepublish/");
    expect(w.moveRecord(ID).stopped_reason).toContain("does not exclude prepublish/");
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });

  test.each<[string, string]>([
    ["the row is public", "UPDATE datasets SET storage_location = 'public'"],
    ["the row is prepublish", "UPDATE datasets SET storage_location = 'prepublish'"],
    ["it is being published", "UPDATE datasets SET storage_location = 'promoting'"],
    ["it is being taken back", "UPDATE datasets SET storage_location = 'returning'"],
    ["it is not private", "UPDATE datasets SET visibility = 'public'"],
    ["it is the run of another move", "UPDATE dataset_migrations SET run_id = 'another'"],
    ["the move has no record", "DELETE FROM dataset_migrations"],
    ["it is the run of a publication", "UPDATE copy_runs SET kind = 'promotion'"],
    ["it was called off", "UPDATE copy_runs SET called_off_at = datetime('now')"],
  ])("nothing at all when %s", async (_name, sql) => {
    await toLanes();
    w.db.run(sql);
    const asked = w.s3.log.length;
    await drain();
    expect(w.s3.log.length).toBe(asked);
    expect(w.live(NEW)).toEqual([marker(NEW)]);
    expect(w.queue.waiting).toEqual([]);
  });

  test("a run left by a publication is not joined, and what is recorded of publications stays as it is", async () => {
    await begun();
    const runId = w.moveRecord(ID).run_id as string;
    w.db.run(
      `INSERT INTO copy_runs (dataset_id, run_id, kind, stage, started_at, pass_started_at, done_at)
       VALUES ('${ID}', 'left', 'promotion', 'copy', datetime('now'), datetime('now'), datetime('now'))`,
    );
    expect(state(await w.move(ID))).toBe("more");
    expect(w.run(ID)).toMatchObject({ run_id: runId, kind: "move", done_at: null });
    // A record of the same id, which only a wrong statement would touch.
    w.db.run(
      `INSERT INTO dataset_promotions (dataset_id, run_id, started_at) VALUES ('${ID}', '${runId}', datetime('now'))`,
    );
    const record = () => w.db.query("SELECT * FROM dataset_promotions").all();
    const was = record();
    await drain();
    expect(w.run(ID)?.done_at).not.toBeNull();
    expect(record()).toEqual(was);
  });

  test("no row says that a lane is past a file that is not remembered", async () => {
    w.limits = { ...w.limits, inFlight: 1, lanes: { ...w.limits.lanes, beatMs: 5 } };
    await toLanes();
    const message = messageFor("objects");
    const lane = (message.body as { lane: number }).lane;
    const cursor = () => w.lanes(ID).find((l) => l.lane === lane)?.cursor;
    // The first file is done; the second is waited for, and beats go on meanwhile.
    w.next("CopyObject", () => w.s3.holdNext("CopyObject", 60_000), 2);
    const running = w.queue.deliver(message, w.bindings());
    while (w.s3.holding() === 0 || !cursor()) await Bun.sleep(1);
    const names = remembered().map(({ name }) => name);
    expect(names).toContain((cursor() as string).slice(OLD.length));
    w.s3.releaseHolds();
    await running;
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });

  test.each(["before", "after"] as const)(
    "a record that D1 fails to write once, %s it took effect, is written after all",
    async (when) => {
      await toLanes();
      let writes = 0;
      w.d1 = (d1) =>
        failingD1(d1, when, (sql) => {
          if (sql.includes("INTO dataset_migration_copies")) writes += 1;
          else return false;
          return writes === 1;
        });
      await drain(1);
      w.d1 = null;
      expect(writes).toBeGreaterThan(1);
      expect(remembered()).toHaveLength(before.size - 1);
      expect(state(await through())).toBe("waiting");
      expectCopied();
    },
  );

  test("a lane that has outlived its move names nothing in the record of the next one", async () => {
    await begun();
    const runId = w.moveRecord(ID).run_id as string;
    const name = [{ name: "qa/report.html", etag: "1" }];
    await copiesOf(w.bindings().DB, ID, "of another").remember(name);
    expect(remembered()).toEqual([]);
    await copiesOf(w.bindings().DB, ID, runId).remember(name);
    expect(remembered()).toEqual(name);
  });

  test("while it cannot be written the lane does not say how far it is", async () => {
    await toLanes();
    const message = messageFor("objects");
    const { lane } = message.body as { lane: number };
    w.d1 = (d1) => failingD1(d1, "before", (sql) => sql.includes("INTO dataset_migration_copies"));
    expect(await w.queue.deliver(message, w.bindings())).toBe("retried");
    w.d1 = null;
    expect(w.live(`${NEW}objects/SHA`).length).toBeGreaterThan(0);
    expect(w.lanes(ID).find((l) => l.lane === lane)).toMatchObject({ cursor: null, done_at: null });
    timePasses();
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });
});

describe("one file in the way", () => {
  test("whose bytes are not its key's: the lane stops, the bad copy goes, and once repaired it goes on", async () => {
    const right = "what the key promises";
    const path = dataFile(right);
    await toLanes({ ...FILES, [path]: text("something else, longer").slice(0, right.length) });
    await drain();
    expect(at(`${NEW}${path}`)).toBeUndefined();
    const told = await w.move(ID);
    expect(told).toMatchObject({ status: 409, body: { key: `${OLD}${path}`, step: "copy" } });
    expect(told.body.error).toContain("checksum");
    expect(told.body.error).not.toContain("SHA256E");
    expect(w.moveRecord(ID)).toMatchObject({ stopped_key: `${OLD}${path}`, lease: null });
    put(`${OLD}${path}`, text(right));
    before = contents(OLD);
    expect(state(await through())).toBe("waiting");
    expect(contents(NEW)).toEqual(before);
    expect(w.where(ID).storage_location).toBe("prepublish");
    expect(w.moveRecord(ID).stopped_reason).toBeNull();
  });

  test("that changes while it is copied is copied as it is then, in another pass", async () => {
    await toLanes();
    const path = "version/v0.1.0.json";
    const message = messageFor("version");
    w.next("CopyObject", () => put(`${OLD}${path}`, text('{"a":2}')));
    await w.queue.deliver(message, w.bindings());
    before = contents(OLD);
    expect(state(await through())).toBe("waiting");
    expect(w.read(`${NEW}${path}`)).toBe('{"a":2}');
    expectCopied();
  });

  test("that is there already, as long and not the same, is made again", async () => {
    await begun();
    const paths = [dataFile("file 1"), "version/v0.1.0.json"];
    for (const path of paths) put(`${NEW}${path}`, new Uint8Array(before.get(path)?.length ?? 0));
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });
});

test("something in a folder that no move knows: once a person has put it among the files, they are looked at again", async () => {
  await toLanes();
  await drain();
  put(`${OLD}unknown/late.txt`, text("late"));
  const stopped = await w.move(ID);
  expect(stopped).toMatchObject({ status: 409, body: { key: `${OLD}unknown/` } });
  expect(w.where(ID).storage_location).toBe("migrating");
  w.s3.putDeleteMarker(BUCKET, `${OLD}unknown/late.txt`);
  put(`${OLD}qa/late.txt`, text("late"));
  before = contents(OLD);
  expect(state(await through())).toBe("waiting");
  expectCopied();
});

describe("a command that is cut off", () => {
  test("leaves the lanes at work, and keeps the next one waiting for two minutes at the most", async () => {
    await begun();
    // Its last statement never comes.
    const gone = (sql: string) => /UPDATE dataset_migrations SET lease = NULL/.test(sql);
    w.d1 = (d1) => failingD1(d1, "before", gone);
    expect(state(await w.move(ID))).toBe("more");
    w.d1 = null;
    const left = w.db
      .query<{ s: number }, []>(
        "SELECT strftime('%s', lease_until) - strftime('%s', 'now') AS s FROM dataset_migrations",
      )
      .get()?.s as number;
    expect(left).toBeGreaterThan(60);
    expect(left).toBeLessThanOrEqual(120);
    await drain();
    expect(w.run(ID)?.done_at).not.toBeNull();
    expect((await w.move(ID)).body.code).toBe("migration_busy");
    w.db.run("UPDATE dataset_migrations SET lease_until = datetime(lease_until, '-121 seconds')");
    const made = w.s3.opCount("CopyObject");
    expect(state(await w.move(ID))).toBe("waiting");
    expect(w.s3.opCount("CopyObject")).toBe(made);
    expectCopied();
  });

  test("the end is the command's own work, for which it holds the move as long as before", async () => {
    await toLanes();
    await drain();
    let left = 0;
    w.next("ListObjectsV2", () => {
      left = w.db
        .query<{ s: number }, []>(
          "SELECT strftime('%s', lease_until) - strftime('%s', 'now') AS s FROM dataset_migrations",
        )
        .get()?.s as number;
    });
    expect(state(await w.move(ID))).toBe("waiting");
    expect(left).toBeGreaterThan(14 * 60);
    expectCopied();
  });

  test("a delivery that is cut off: the lane is taken again when its lease is over, and nothing is lost", async () => {
    await toLanes();
    const message = messageFor("objects");
    // It copies, and from then on D1 does not answer it.
    let away = false;
    w.d1 = (d1) =>
      failingD1(d1, "before", (sql) => {
        if (sql.includes("INTO dataset_migration_copies")) away = true;
        return away;
      });
    await w.queue.deliver(message, w.bindings());
    w.d1 = null;
    expect(away).toBe(true);
    expect(w.lanes(ID).some((l) => l.lease !== null)).toBe(true);
    timePasses();
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });
});

describe("taken back while it is copied", () => {
  /** A lane that waits for one of its copies: its delivery, in a list so that nobody waits for it here. */
  async function atWork(): Promise<[Promise<unknown>]> {
    w.limits = { ...w.limits, inFlight: 1, lanes: { ...w.limits.lanes, beatMs: 5 } };
    await toLanes();
    const message = messageFor("objects");
    w.s3.holdNext("CopyObject", 60_000);
    const running = w.queue.deliver(message, w.bindings());
    while (w.s3.holding() === 0) await Bun.sleep(1);
    return [running];
  }
  const expectBack = () => {
    expect(w.where(ID)).toEqual({ storage_location: "public", visibility: "private" });
    expect(contents(OLD)).toEqual(before);
    expect(w.hasEntry(ID)).toBe(true);
    expect([w.run(ID), w.lanes(ID)]).toEqual([null, []]);
    expect(remembered()).toEqual([]);
  };

  test("the lanes end first: nothing goes back while one is at work, and none writes after it", async () => {
    const running = await atWork();
    const first = await rollback();
    expect(first.body).toMatchObject({ state: "more", step: "rollback" });
    expect(w.where(ID).storage_location).toBe("migrating");
    expect(w.moveRecord(ID).rolled_back_at).toBeNull();
    // The others find out at their next turn, and do not take the run away from under the rollback.
    await drain();
    expect(state(await rollback())).toBe("more");
    expect(w.where(ID).storage_location).toBe("migrating");

    // Time for a beat, by which the one at work finds out: it makes no copy after the one that S3 has begun.
    await Bun.sleep(40);
    const made = w.s3.opCount("CopyObject");
    w.s3.releaseHolds();
    await Promise.all(running);
    expect(state(await rollback())).toBe("done");
    expectBack();
    await drain();
    expect(w.s3.opCount("CopyObject")).toBe(made);
    expect(w.audits(ID)).toEqual(["begun", "rolled_back"]);
    // And it can be moved again.
    expect(state(await w.move(ID))).toBe("waiting");
    w.later(ID, 3);
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });

  test("a command that was slower than its lease begins no lanes behind the rollback", async () => {
    await begun();
    let taken: Promise<Answer> | null = null;
    let open = () => {};
    const over = new Promise<void>((resolve) => {
      open = resolve;
    });
    // The marker is there, and the command is about to begin the run: from here on it stands still, its lease runs
    // out, and a rollback has seen that no lane is at work when it goes on.
    let rows = 0;
    w.d1 = (d1) =>
      interceptingD1(d1, async (sql) => {
        if (!sql.startsWith("SELECT r.*") || ++rows > 1) return;
        w.d1 = null;
        w.db.run("UPDATE dataset_migrations SET lease_until = datetime('now', '-1 seconds')");
        // It may not be there even for the moment until the row changes.
        w.db.run(
          "CREATE TRIGGER begun BEFORE INSERT ON copy_runs BEGIN SELECT RAISE(ABORT, 'a run was begun'); END",
        );
        w.next("GetBucketPolicy", () => open());
        taken = rollback();
        await over;
      });
    const slow = await w.move(ID);
    expect(slow).toMatchObject({ status: 409, body: { code: "migration_taken_over" } });
    expect([w.run(ID), w.lanes(ID)]).toEqual([null, []]);
    expect(w.queue.sent).toEqual([]);
    expect(state((await taken) as unknown as Answer)).toBe("done");
    expectBack();
    expect(w.live(NEW)).toEqual([marker(NEW)]);
  });

  test.each<[string, string]>([
    ["is wanted again", "UPDATE copy_runs SET called_off_at = NULL"],
    [
      "has a lane at work",
      "UPDATE copy_lanes SET lease = 'x', lease_until = datetime('now', '+1 minutes') WHERE lane = 1",
    ],
  ])("a run that %s by the time it would be forgotten is not", async (_what, sql) => {
    await toLanes();
    w.db.run("UPDATE copy_runs SET called_off_at = datetime('now')");
    const { length } = w.lanes(ID);
    let asked = 0;
    w.d1 = (d1) =>
      interceptingD1(
        d1,
        () => {},
        (statements) => {
          if (!statements.some((s) => s.sql.startsWith("DELETE FROM copy_runs"))) return;
          asked += 1;
          w.db.run(sql);
        },
      );
    await w.queue.deliver(messageFor("version"), w.bindings());
    w.d1 = null;
    expect(asked).toBe(1);
    expect(w.run(ID)).not.toBeNull();
    expect(w.lanes(ID)).toHaveLength(length);
  });

  test("a lane whose call is dead is waited for until its lease is over", async () => {
    await toLanes();
    w.db.run(
      "UPDATE copy_lanes SET lease = 'dead', lease_until = datetime('now', '+1 minutes') WHERE lane = 1",
    );
    expect(state(await rollback())).toBe("more");
    expect(w.where(ID).storage_location).toBe("migrating");
    timePasses();
    expect(state(await rollback())).toBe("done");
    expectBack();
  });

  test("a rollback that nobody goes on with: the move begins its copying anew, once the lanes have ended", async () => {
    const running = await atWork();
    expect(state(await rollback())).toBe("more");
    expect(state(await w.move(ID))).toBe("more");
    expect(w.run(ID)?.called_off_at).not.toBeNull();
    w.s3.releaseHolds();
    await Promise.all(running);
    expect(state(await through())).toBe("waiting");
    expectCopied();
  });

  test("when the lanes are done and the row has not changed yet", async () => {
    await toLanes();
    await drain();
    expect(state(await rollback())).toBe("done");
    expectBack();
  });
});

test("a dataset that is deleted while it is copied leaves no lane, and its messages do nothing", async () => {
  // An id the test environment may delete.
  const id = "xx098702";
  w.legacy(id, FILES);
  expect(state(await w.move(id))).toBe("waiting");
  w.later(id, 3);
  expect(state(await w.move(id))).toBe("more");
  const { steps } = await deleteDatasetCascade(w.bindings().DB, w.bindings(), id);
  expect(steps.d1).toMatchObject({ success: true });
  expect([w.run(id), w.lanes(id)]).toEqual([null, []]);
  const asked = w.s3.log.length;
  await drain();
  expect(w.s3.log.length).toBe(asked);
  expect(w.live(`prepublish/${id}/`)).toEqual([]);
});
