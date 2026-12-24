/**
 * A publication copied in lanes, by the consumer of a queue (ADR 0195, #3343): the lanes cover every key, a pass
 * proves what it did before, and no message, however late, doubled or cut off, loses or repeats work that counts.
 *
 * Driven through `/approve` and the Worker's `queue()`. What is real is said in `helpers/publishing-world.ts`; the
 * queue delivers when a test says so, which is how the bad moments are made. `promotion.test.ts` has the same
 * publication without the queue, and every rule about one file.
 *
 * CI TIER: unit-pure. Offline: a request to any other host answers 503 here, and is a failure.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { annexMarkerKey } from "../../shared/storage-location.js";
import { LANE_TRIES } from "../src/services/copy-lanes-record";
import { failingD1, interceptingD1, yieldingD1 } from "./helpers/d1";
import type { Waiting } from "./helpers/driven-queue";
import {
  type Answer,
  BUCKET,
  FROM,
  ID,
  MIB,
  type PublishingWorld,
  TO,
  sha256Key,
  startPublishingWorld,
  text,
} from "./helpers/publishing-world";

let w: PublishingWorld;
let logged: string[];
const real = { log: console.log, error: console.error, warn: console.warn };

beforeEach(async () => {
  logged = [];
  console.log = (...args: unknown[]) => logged.push(args.join(" "));
  console.error = () => {};
  console.warn = () => {};
  w = await startPublishingWorld();
});
afterEach(async () => {
  await w.stop();
  Object.assign(console, real);
  expect(w.strangers).toEqual([]);
});

const at = (key: string) => w.s3.current(BUCKET, key);
const read = (key: string) => {
  const found = at(key);
  return found ? new TextDecoder().decode(found.data) : null;
};
const locked = (key: string) => at(key)?.lock?.mode === "GOVERNANCE";
const copies = (path: string) =>
  w.s3.calls("CopyObject").filter((c) => c.key === `${TO}${path}` && c.status === 200);
const passesOver = () => logged.filter((line) => /: copy pass \d+ over/.test(line));

/** The publication went past the promotion, every staged file is public with its bytes, and no trace is left. */
function expectPublished(answer: Answer): void {
  expect(answer.body.step, JSON.stringify(answer.body)).toBe("tag_protect");
  expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });
  const staged = w.s3.keys(BUCKET, FROM).filter((key) => at(key));
  expect(staged.length).toBeGreaterThan(1);
  for (const key of staged) {
    const to = `${TO}${key.slice(FROM.length)}`;
    expect(at(to)?.etag === undefined ? null : Bun.hash(at(to)?.data as Uint8Array), to).toBe(
      Bun.hash(at(key)?.data as Uint8Array),
    );
    const isData = to.startsWith(`${TO}objects/`) && to !== annexMarkerKey(TO);
    expect(locked(to), to).toBe(isData);
  }
  expect(w.run()).toBeNull();
  expect(w.lanes()).toEqual([]);
}

/** The copying is over without an approval, and every staged file is there with its bytes, a data file locked. */
function expectCopied(what: string): void {
  expect(w.run(), what).toMatchObject({ stage: "copy", stopped_at: null });
  expect(w.run()?.done_at, what).not.toBeNull();
  for (const key of w.s3.keys(BUCKET, FROM)) {
    const to = `${TO}${key.slice(FROM.length)}`;
    expect(read(to), `${what}: ${to}`).toBe(read(key));
    expect(locked(to), `${what}: ${to}`).toBe(
      to.startsWith(`${TO}objects/`) && to !== annexMarkerKey(TO),
    );
  }
}

/** Approve until the copying has begun and its lanes are on the queue. */
async function toLanes(): Promise<string> {
  let token: string | undefined;
  for (let i = 0; i < 20; i++) {
    const answer = await w.approve({ s3_promote_continuation_token: token });
    expect(answer.body.hasMore, JSON.stringify(answer.body)).toBe(true);
    token = answer.body.s3_promote_continuation_token as string;
    if (w.run()?.stage === "copy") return token;
    await w.queue.drain(w.env());
  }
  throw new Error("the copying did not begin");
}

const fill = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => w.stageData(text(`file ${String(from + i)}`)));
const bodyOf = (message: Waiting | undefined) =>
  message?.body as { run_id: string; pass: number; lane: number };

describe("the lanes of a pass", () => {
  test("cover every key there can be, and are closed by files or by bytes", async () => {
    fill(8);
    for (let i = 0; i < 7; i++) w.stage(`zarr/store/${i}`, text("x"));
    w.stage("version/v1.0.0.json", new Uint8Array(3000));
    w.stage("version/v1.0.0-summary.json", new Uint8Array(3000));
    w.stage("version/v1.0.1.json", text("{}"));
    w.limits.lanes.bytes = 5000;
    await toLanes();
    const lanes = w.lanes().filter((l) => l.lane !== 0);
    const of = (folder: string) => lanes.filter((l) => l.folder === folder);
    // Nine keys with the marker, seven, two files of 3000 bytes and one more, and none.
    expect(
      ["objects", "version", "zarr", "nemar-derivatives", "qa"].map((f) => of(f).length),
    ).toEqual([3, 2, 3, 1, 1]);
    for (const folder of new Set(lanes.map((l) => l.folder as string))) {
      const bounds = of(folder);
      expect(bounds[0]?.after_key).toBeNull();
      expect(bounds.at(-1)?.until_key).toBeNull();
      for (let i = 1; i < bounds.length; i++) {
        expect(bounds[i]?.after_key).toBe(bounds[i - 1]?.until_key as string);
        expect(bounds[i]?.after_key).not.toBeNull();
      }
    }
    expect(w.queue.waiting).toHaveLength(lanes.length);
    await w.queue.drain(w.env(), { atOnce: 4 });
    expectPublished(await w.approve());
  });

  test("a file that arrives in a folder is copied, wherever it sorts, and in a folder that was empty", async () => {
    fill(6);
    w.stage("version/v1.0.0.json", text("{}"));
    await toLanes();
    const objects = w.lanes().filter((l) => l.folder === "objects");
    const name = (key: unknown) => String(key).slice(`${FROM}objects/`.length);
    const [first, second] = [name(objects[0]?.until_key), name(objects[1]?.until_key)];
    // Once this pass is through with their lanes, so that only the next one can see them.
    const late = w
      .lanes()
      .filter((l) => l.folder === "objects" || l.folder === "version")
      .map((l) => l.lane);
    for (const lane of late) {
      const i = w.queue.waiting.findIndex((m) => bodyOf(m).lane === lane);
      await w.queue.deliver(w.queue.waiting.splice(i, 1)[0] as Waiting, w.env());
    }
    let between = text("");
    for (let i = 0; sha256Key(between) <= first || sha256Key(between) >= second; i++) {
      between = text(`f ${String(i).padStart(4, "0")}`);
    }
    const early = `MD5E-s5--${new Bun.CryptoHasher("md5").update("early").digest("hex")}.edf`;
    const last = "WORM-s4-m1--last.edf";
    const arrived = [
      w.stageData(text("early"), early),
      w.stageData(between),
      w.stageData(text("last"), last),
    ];
    w.stage("qa/late.html", text("late"));
    // After the last key its folder had: nothing under `objects/` sorts after the marker.
    w.stage("version/v2.0.0.json", text("late"));
    await w.queue.drain(w.env(), { atOnce: 3 });
    expectPublished(await w.approve());
    for (const key of arrived) expect(copies(`objects/${key}`), key).toHaveLength(1);
    expect(read(`${TO}qa/late.html`)).toBe("late");
  });

  test("a listing that takes several turns makes each lane once, and they are worked on before it ends", async () => {
    fill(14);
    w.s3.setPageSize(2);
    w.limits.requests = 1;
    w.limits.lanes.turnRequests = 2;
    await toLanes();
    // The first message is the listing's own, because this call could not end it.
    expect(bodyOf(w.queue.waiting[0]).lane).toBe(0);
    expect(w.lanes()[0]?.done_at).toBeNull();
    const done = () => w.lanes().filter((l) => l.lane !== 0 && l.done_at !== null).length;
    let early = 0;
    for (let i = 0; i < 12 && w.lanes()[0]?.done_at === null; i++) {
      await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
      early = done();
    }
    expect(early).toBeGreaterThan(0);
    await w.queue.drain(w.env(), { atOnce: 4 });
    const answer = await w.approve();
    expectPublished(answer);
    for (const key of w.s3.keys(BUCKET, `${FROM}objects/SHA`)) {
      expect(copies(key.slice(FROM.length)), key).toHaveLength(1);
    }
  });
});

describe("a call that is cut off", () => {
  /** A little of everything: some small files in two lanes, one that takes parts, and one of another folder. */
  const deposit = () => {
    fill(2);
    w.stageData(new Uint8Array(11 * MIB).fill(5));
    w.stage("version/v1.0.0.json", text("{}"));
  };

  test("before any of its writes: the next delivery goes on, and nothing is lost or left unverified", async () => {
    w.limits.inFlight = 2;
    deposit();
    const bucket = w.s3.snapshot();
    let cuts = 0;
    for (let writes = 0; ; writes++) {
      w.again(bucket);
      await toLanes();
      // One call after the other, and one of them is cut off after so many writes of them all.
      const cut = w.cut(writes);
      while (w.queue.waiting.length > 0 && !cut.off) {
        await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
      }
      w.revive();
      if (!cut.off) break;
      cuts += 1;
      // It is delivered again while its own lease still stands, and waits for that.
      const again = w.queue.waiting.at(-1) as Waiting;
      expect(again.attempts).toBe(2);
      const held = w.lanes().some((l) => l.lane === bodyOf(again).lane && l.lease !== null);
      if (held) {
        w.queue.waiting.pop();
        expect(await w.queue.deliver(again, w.env())).toBe("retried");
        expect(w.queue.waiting.at(-1)?.delaySeconds).toBe(120);
      }
      w.timePasses();
      await w.queue.drain(w.env(), { atOnce: 3 });
      expectCopied(`cut off after ${writes} writes`);
    }
    expectPublished(await w.publish());
    // Copies, locks, a multipart copy's requests, and the records between them.
    expect(cuts).toBeGreaterThan(30);
  }, 300_000);

  test.each(["before", "after"] as const)(
    "by nothing but a database that fails once, %s the statement took effect: no key is left out, and no approval is needed",
    async (when) => {
      fill(5);
      w.stage("version/v1.0.0.json", text("{}"));
      const bucket = w.s3.snapshot();
      // The listing is the queue's too, in several turns.
      w.limits.requests = 1;
      w.limits.lanes.files = 2;
      w.limits.lanes.turnRequests = 2;
      let failures = 0;
      for (let nth = 1; ; nth++) {
        w.again(bucket);
        w.s3.setPageSize(2);
        await toLanes();
        let calls = 0;
        let failed = false;
        w.d1 = (d1) =>
          failingD1(d1, when, () => {
            calls += 1;
            failed ||= calls === nth;
            return calls === nth;
          });
        for (let i = 0; i < 4 && w.run()?.done_at === null; i++) {
          await w.queue.drain(w.env());
          if (w.run()?.done_at === null) w.timePasses();
        }
        w.d1 = null;
        expectCopied(`statement ${nth}`);
        expect(w.lanes()[0]?.objects, `statement ${nth}`).toBe(6);
        if (!failed) break;
        failures += 1;
      }
      expectPublished(await w.publish());
      expect(failures).toBeGreaterThan(40);
    },
    300_000,
  );

  test("what it had copied makes its pass one that copied something", async () => {
    // The file is there and locked, but the call that did it recorded nothing. Without that mark the pass would
    // look as if it had found nothing to do, and be the last one.
    fill(1);
    w.limits.lanes.files = 1;
    await toLanes();
    const lane = w.queue.waiting.findIndex((m) =>
      w.lanes().some((l) => l.lane === bodyOf(m).lane && l.folder === "objects" && !l.after_key),
    );
    const [message] = w.queue.waiting.splice(lane, 1);
    // Its lease, the copy and the lock; then nothing more.
    const cut = w.cut(3);
    await w.queue.deliver(message as Waiting, w.env());
    w.revive();
    expect(cut.off).toBe(true);
    expect(w.s3.keys(BUCKET, `${TO}objects/SHA`).every(locked)).toBe(true);
    w.timePasses();
    await w.queue.drain(w.env());
    expect(passesOver()).toHaveLength(2);
    expectPublished(await w.approve());
  });

  test("again and again: a person hears of it", async () => {
    fill(4);
    await toLanes();
    const [message] = w.queue.waiting;
    const { lane } = bodyOf(message);
    w.db.run(
      `UPDATE copy_lanes SET tries = ${LANE_TRIES - 1}, lease = 'dead', lease_until = datetime('now', '-1 minutes') WHERE lane = ${lane}`,
    );
    await w.queue.drain(w.env());
    expect(w.run()?.stopped_reason).toContain("cut off or failed 8 times in a row");
    const told = await w.approve();
    expect(told.body.hasMore).toBe(true);
    await w.queue.drain(w.env());
    expectPublished(await w.publish());
  });

  test("a slow one that comes back after its lane was taken writes nothing more", async () => {
    w.limits.inFlight = 1;
    w.limits.lanes.beatMs = 5;
    const keys = fill(3).sort();
    await toLanes();
    const message = w.queue.waiting.shift() as Waiting;
    w.s3.holdNext("CopyObject", 60_000);
    const slow = w.queue.deliver(message, w.env());
    while (w.s3.holding() === 0) await Bun.sleep(1);
    // Its beats stopped for two minutes, and another delivery has the lane. Nothing of the slow one's counts now.
    w.db.run(
      "UPDATE copy_lanes SET lease = 'another', lease_until = datetime('now', '+2 minutes') WHERE lease IS NOT NULL",
    );
    await Bun.sleep(40);
    const before = {
      copies: w.s3.opCount("CopyObject"),
      locks: w.s3.opCount("PutObjectRetention"),
    };
    w.s3.releaseHolds();
    expect(await slow).toBe("acked");
    // The one copy that S3 had already begun, and no lock and no other copy after it.
    expect(w.s3.opCount("CopyObject")).toBe(before.copies);
    expect(w.s3.opCount("PutObjectRetention")).toBe(before.locks);
    const lane = w.lanes().find((l) => l.lease !== null);
    expect(lane).toMatchObject({ lease: "another", done_at: null, cursor: null });
    w.timePasses();
    w.queue.waiting.push({ ...message, attempts: 2 });
    await w.queue.drain(w.env());
    expectPublished(await w.approve());
    expect(keys.every((key) => locked(`${TO}objects/${key}`))).toBe(true);
  });

  test("a row that changes under a running lane ends its writing", async () => {
    w.limits.inFlight = 1;
    w.limits.lanes.beatMs = 5;
    fill(3);
    await toLanes();
    w.s3.holdNext("CopyObject", 60_000);
    const running = w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
    while (w.s3.holding() === 0) await Bun.sleep(1);
    w.db.run("UPDATE datasets SET storage_location = 'public'");
    await Bun.sleep(40);
    const before = w.s3.opCount("CopyObject");
    w.s3.releaseHolds();
    expect(await running).toBe("acked");
    expect(w.s3.opCount("CopyObject")).toBe(before);
    expect(w.s3.opCount("PutObjectRetention")).toBe(0);
    // Nobody will ask for this run any more, and its messages find nothing.
    await w.queue.drain(w.env());
    expect(w.run()).toBeNull();
    expect(w.s3.opCount("CopyObject")).toBe(before);
  });
});

describe("messages", () => {
  test("one that comes twice at once is worked on once", async () => {
    w.d1 = yieldingD1;
    const keys = fill(3);
    await toLanes();
    const twice = w.queue.waiting.flatMap((m) => [m, { ...m }]);
    w.queue.waiting.length = 0;
    await Promise.all(twice.map((m) => w.queue.deliver(m, w.env())));
    for (const key of keys) expect(copies(`objects/${key}`), key).toHaveLength(1);
    await w.queue.drain(w.env(), { atOnce: 4 });
    for (const key of keys) {
      expect(w.s3.versions(BUCKET, `${TO}objects/${key}`), key).toHaveLength(1);
    }
    expectPublished(await w.approve());
  });

  test("in any order", async () => {
    fill(10);
    for (let i = 0; i < 5; i++) w.stage(`zarr/${i}`, text(`${i}`));
    await toLanes();
    // The newest first, which finishes a next pass's lanes before an older message is delivered at all.
    await w.queue.drain(w.env(), { pick: (waiting) => waiting - 1 });
    expectPublished(await w.approve());
  });

  test("of an older pass or an older run, or of a dataset that is gone: acknowledged, and nothing is asked of S3", async () => {
    fill(4);
    await toLanes();
    const old = w.queue.waiting.map((m) => ({ ...m }));
    await w.queue.drain(w.env());
    const quiet = async (messages: Waiting[]) => {
      const before = w.s3.log.length;
      for (const m of messages) expect(await w.queue.deliver(m, w.env())).toBe("acked");
      expect(w.queue.waiting).toEqual([]);
      expect(w.s3.log.length).toBe(before);
    };
    // The run has ended with its second pass, and its rows are still there.
    expect(w.run()).toMatchObject({ pass: 2, stage: "copy" });
    await quiet(old);
    expectPublished(await w.approve());
    await quiet(old);
    // Another run of the same dataset, with lanes of the same numbers.
    w.db.run("UPDATE datasets SET storage_location = 'promoting', visibility = 'private'");
    w.db.run("DELETE FROM dataset_promotions");
    await w.approve();
    const now = w.lanes();
    expect(now.length).toBeGreaterThan(0);
    w.queue.waiting.length = 0;
    await quiet(old);
    expect(w.lanes()).toEqual(now);
    w.db.run("DELETE FROM datasets");
    await quiet(old);
  });

  test("the last two lanes of a pass, finished at the same moment, begin one next pass", async () => {
    fill(6);
    await toLanes();
    while (w.queue.waiting.length > 2) {
      await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
    }
    const lanes = w.lanes().filter((l) => l.lane !== 0).length;
    // Both calls have recorded their lane before either reads the run, and have read it before either ends the pass.
    const meeting = () => {
      let arrived = 0;
      let open = () => {};
      const both = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        arrived += 1;
        if (arrived === 2) open();
        return both;
      };
    };
    const [reads, ends] = [meeting(), meeting()];
    let ending = 0;
    w.d1 = (d1) =>
      interceptingD1(
        d1,
        (sql) => (sql.startsWith("SELECT r.*") ? reads() : undefined),
        (statements) => {
          if (!statements[0]?.sql.startsWith("UPDATE copy_runs SET done_at")) return;
          ending += 1;
          return ends();
        },
      );
    const last = w.queue.waiting.splice(0);
    await Promise.all(last.map((m) => w.queue.deliver(m, w.env())));
    expect(ending).toBe(2);
    w.d1 = null;
    expect(w.run()).toMatchObject({ pass: 2, done_at: null });
    expect(passesOver()).toHaveLength(1);
    expect(w.queue.waiting.map((m) => bodyOf(m).pass)).toEqual(Array(lanes).fill(2));
    await w.queue.drain(w.env(), { atOnce: 4 });
    expect(passesOver()).toHaveLength(2);
    expectPublished(await w.approve());
  });

  test("a next pass that was begun and not sent is sent by the message that is delivered again", async () => {
    fill(4);
    await toLanes();
    while (w.queue.waiting.length > 1) {
      await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
    }
    const last = w.queue.waiting.shift() as Waiting;
    const send = w.queue.queue.sendBatch;
    w.queue.queue.sendBatch = async () => {
      throw new Error("the queue is away (test)");
    };
    expect(await w.queue.deliver(last, w.env())).toBe("retried");
    w.queue.queue.sendBatch = send;
    expect(w.run()).toMatchObject({ pass: 2, sent_at: null });
    // Nobody waits for the run: only that one message is left of it.
    expect(w.queue.waiting).toHaveLength(1);
    await w.queue.drain(w.env());
    expect(w.run()?.done_at).not.toBeNull();
    expectPublished(await w.approve());
  });
});
