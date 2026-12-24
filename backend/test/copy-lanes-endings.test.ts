/**
 * How the lanes a publication is copied in come to an end when something is in the way (ADR 0195, #3343): a stop that
 * never passes, a copy that ended long ago, two approvals at once, a request without an answer, a message that is
 * given up. The rest is in `copy-lanes.test.ts` and `copy-lanes-approval.test.ts`; the CLI's own loop against a stop
 * that never passes is in `test/publication-lanes-cli.test.ts`.
 *
 * CI TIER: unit-pure. Offline: a request to any other host answers 503 here, and is a failure.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LANE_IN_FLIGHT, LANE_MESSAGE_RETRIES } from "../src/services/copy-lanes";
import { LANE_TRIES, MAX_STOPS } from "../src/services/copy-lanes-record";
import { MAX_PASSES } from "../src/services/promotion-copy";
import { interceptingD1, wrapD1 } from "./helpers/d1";
import type { Waiting } from "./helpers/driven-queue";
import {
  type Answer,
  BUCKET,
  FROM,
  type PublishingWorld,
  TO,
  startPublishingWorld,
  text,
} from "./helpers/publishing-world";

let w: PublishingWorld;
let logged: string[];
const real = {
  log: console.log,
  error: console.error,
  warn: console.warn,
  timeout: AbortSignal.timeout,
};

beforeEach(async () => {
  logged = [];
  for (const level of ["log", "error", "warn"] as const) {
    console[level] = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  }
  w = await startPublishingWorld();
});
afterEach(async () => {
  AbortSignal.timeout = real.timeout;
  await w.stop();
  Object.assign(console, { log: real.log, error: real.error, warn: real.warn });
  expect(w.strangers).toEqual([]);
});

const at = (key: string) => w.s3.current(BUCKET, key);
const read = (key: string) => {
  const found = at(key);
  return found ? new TextDecoder().decode(found.data) : null;
};
const fill = (count: number) =>
  Array.from({ length: count }, (_, i) => w.stageData(text(`file ${i}`)));
const bodyOf = (message: Waiting | undefined) => message?.body as { pass: number; lane: number };
const passesOver = () => logged.filter((line) => /: copy pass \d+ over/.test(line));

function expectPublished(answer: Answer): void {
  expect(answer.body.step, JSON.stringify(answer.body)).toBe("tag_protect");
  expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });
  for (const key of w.s3.keys(BUCKET, FROM).filter((k) => at(k))) {
    expect(read(`${TO}${key.slice(FROM.length)}`), key).toBe(read(key));
  }
  expect([w.run(), w.lanes()]).toEqual([null, []]);
}

/** Approve and deliver until the copying has begun and its lanes are on the queue; the token of the last answer. */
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

/** Take the message of the lane that has `folder`'s first keys off the queue. */
function messageFor(folder: string): Waiting {
  const lane = w.lanes().find((l) => l.folder === folder && l.after_key === null)?.lane;
  const i = w.queue.waiting.findIndex((m) => bodyOf(m).lane === lane);
  return w.queue.waiting.splice(i, 1)[0] as Waiting;
}

describe("a stop that never passes", () => {
  /** Ask as a client does that asks again after every 5xx, and gives itself new tries after every other answer. */
  async function askOn(token: string | undefined): Promise<{ last: Answer; stops: number }> {
    let stops = 0;
    let given = token;
    for (let calls = 0; calls < 60; calls++) {
      const last = await w.approve({ s3_promote_continuation_token: given });
      if (last.status >= 500) stops += 1;
      else if (!last.body.hasMore) return { last, stops };
      given = last.body.s3_promote_continuation_token ?? given;
      await w.queue.drain(w.env());
    }
    throw new Error("it never ends");
  }

  test("is told as one that is not to be asked again, and a person has every try anew", async () => {
    const keys = fill(4);
    const token = await toLanes();
    const key = `${TO}objects/${keys[2]}`;
    w.s3.inject("CopyObject", { status: 403, code: "AccessDenied", key });
    await w.queue.drain(w.env());
    const { last, stops } = await askOn(token);
    expect(stops).toBe(MAX_STOPS - 1);
    expect(last.status).toBe(409);
    expect(last.body).toMatchObject({
      code: "promotion_stopped",
      promotion: { key: `${FROM}objects/${keys[2]}` },
    });
    expect(last.body.error).toContain("HTTP 403 AccessDenied");
    expect(last.body.error).toContain("is not tried by itself any more");
    expect(last.body.error).toContain("approving again with --resume goes on from here");
    expect(last.body.error).not.toContain("does not pass by itself");

    // A call without a continuation is a person's: the count begins again.
    const again = await askOn(undefined);
    expect(again.stops).toBe(MAX_STOPS - 1);
    expect(again.last.status).toBe(409);
    w.s3.clearFaults();
    const copied = () =>
      w.s3.calls("CopyObject").filter((c) => c.status === 200 && c.key.includes("SHA256E")).length;
    expectPublished(await w.publish());
    // From where it was: what was copied is not copied again.
    expect(copied()).toBe(4);
  });

  test("in the look before the row changes: the same, though it begins with the first file each time", async () => {
    for (let i = 0; i < 9; i++) w.stageData(text("four"), `WORM-s4-m${i}--file${i}.edf`);
    // Seven of the nine files are looked at before it, in lanes that are done anew each time.
    const key = `${FROM}objects/WORM-s4-m7--file7.edf`;
    w.s3.inject("HeadObject", { status: 403, code: "AccessDenied", key });
    const { last, stops } = await askOn(undefined);
    expect(stops).toBe(MAX_STOPS - 1);
    expect(last.status).toBe(409);
    expect(last.body.code).toBe("promotion_not_checked");
    expect(last.body.error).toContain("HTTP 403");
    expect(last.body.error).toContain("--resume");
    expect(last.body.error).not.toContain("WORM");
    expect(w.row().storage_location).toBe("prepublish");
    w.s3.clearFaults();
    expectPublished(await w.publish());
  });

  test("is not one that gets a file further each time, however often it stops", async () => {
    const keys = fill(8).sort();
    w.limits.lanes.files = 8;
    w.limits.inFlight = 1;
    const token = await toLanes();
    const failAt = (n: number) => {
      w.s3.clearFaults();
      const key = `${TO}objects/${keys[n]}`;
      w.s3.inject("CopyObject", { status: 403, code: "AccessDenied", key });
    };
    failAt(0);
    for (let n = 0; n < MAX_STOPS + 2; n++) {
      await w.queue.drain(w.env());
      const told = await w.approve({ s3_promote_continuation_token: token });
      expect([told.status, told.body.promotion?.key]).toEqual([500, `${FROM}objects/${keys[n]}`]);
      expect(w.run()?.stops).toBe(1);
      failAt(n + 1);
      expect((await w.approve({ s3_promote_continuation_token: token })).body.hasMore).toBe(true);
    }
    w.s3.clearFaults();
    expectPublished(await w.publish());
  });

  test.each([LANE_TRIES - 1, LANE_TRIES])(
    "does not count a lane's %d failures from before the run was let go on, which a call still has in hand",
    async (tries) => {
      const keys = fill(6).sort();
      const token = await toLanes();
      w.db.run("UPDATE copy_lanes SET tries = ? WHERE lane > 0", [tries]);
      w.s3.inject("CopyObject", { status: 403, code: "AccessDenied" });
      // Lane 1 is at the end of its turn, and has not said so yet.
      let release = () => {};
      const goes = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ending = false;
      w.d1 = (d1) =>
        interceptingD1(
          d1,
          () => {},
          (statements) => {
            if (!statements.some(({ sql }) => sql.includes("SET lease = NULL"))) return;
            ending = true;
            return goes;
          },
        );
      const slow = w.queue.deliver(messageFor("objects"), w.env());
      while (!ending) await Bun.sleep(1);
      w.d1 = null;
      // Another one stops the run, which is told, and let go on.
      const other = w.lanes().find((l) => l.folder === "objects" && l.after_key !== null)?.lane;
      const i = w.queue.waiting.findIndex((m) => bodyOf(m).lane === other);
      await w.queue.deliver(w.queue.waiting.splice(i, 1)[0] as Waiting, w.env());
      expect((await w.approve({ s3_promote_continuation_token: token })).status).toBe(500);
      expect((await w.approve({ s3_promote_continuation_token: token })).body.hasMore).toBe(true);
      w.queue.waiting.length = 0;
      release();
      expect(await slow).toBe("acked");
      // A failure like any other: the first of a new row, and the lane is on the queue again.
      expect(w.run()).toMatchObject({ stopped_at: null, stops: 1 });
      expect(w.lanes().find((l) => l.lane === 1)).toMatchObject({ tries: 1, lease: null });
      expect(w.queue.waiting.map((m) => bodyOf(m).lane)).toEqual([1]);
      expect(at(`${TO}objects/${keys[0]}`)).toBeUndefined();
      w.s3.clearFaults();
      w.timePasses();
      expectPublished(await w.publish());
    },
  );

  test("files that still change in the last pass there may be: that one stop is enough", async () => {
    fill(4);
    const token = await toLanes();
    w.db.run(`UPDATE copy_runs SET pass = ${MAX_PASSES}`);
    w.db.run(`UPDATE copy_lanes SET pass = ${MAX_PASSES}`);
    for (const { body } of w.queue.waiting) (body as { pass: number }).pass = MAX_PASSES;
    await w.queue.drain(w.env());
    const told = await w.approve({ s3_promote_continuation_token: token });
    expect(told.status).toBe(409);
    expect(told.body.error).toContain("the staged files keep changing");
    expectPublished(await w.publish());
  });
});

describe("a copy that is over", () => {
  const VERSION = "version/v1.0.0.json";
  /** Everything is copied, and the terminal was closed: `ago` is when that was. */
  async function copiedBefore(ago: string): Promise<void> {
    fill(7);
    w.stage(VERSION, text("{}"));
    await toLanes();
    await w.queue.drain(w.env());
    expect(w.run()?.done_at).not.toBeNull();
    expect(passesOver()).toHaveLength(2);
    w.db.run("UPDATE copy_runs SET done_at = datetime('now', ?)", [ago]);
  }

  test("for longer than ten minutes: what was written since is copied before it is published", async () => {
    await copiedBefore("-11 minutes");
    const run = w.run()?.run_id;
    const took = w.promotion()?.copy_seconds;
    w.db.run("UPDATE copy_runs SET started_at = datetime('now', '-1 day')");
    w.stage(VERSION, text('{"changed": true}'));
    const late = w.stageData(text("a late one"));
    w.stage("qa/late.html", text("late"));
    const answer = await w.approve();
    expect(answer.body, JSON.stringify(answer.body)).toMatchObject({
      hasMore: true,
      s3_promote_pass: 2,
      s3_promote_done: { objects: 8 },
    });
    expect(w.row().storage_location).toBe("promoting");
    expect(w.run()).toMatchObject({ run_id: run as string, done_at: null });
    await w.queue.drain(w.env());
    // One pass that copied, and a whole one after it that found nothing.
    expect(passesOver()).toHaveLength(4);
    expect(w.promotion()?.copy_seconds).toBe(took as number);
    expectPublished(await w.approve());
    expect(read(`${TO}${VERSION}`)).toBe('{"changed": true}');
    expect(at(`${TO}objects/${late}`)?.lock?.mode).toBe("GOVERNANCE");
    expect(read(`${TO}qa/late.html`)).toBe("late");
  });

  test("for longer than that, and nothing was written: one pass more, and nothing is copied", async () => {
    await copiedBefore("-11 minutes");
    const copies = w.s3.opCount("CopyObject");
    // Two approvals at once begin one pass.
    await Promise.all([w.approve(), w.approve()]);
    await w.queue.drain(w.env());
    expect(passesOver()).toHaveLength(3);
    expectPublished(await w.approve());
    expect(w.s3.opCount("CopyObject")).toBe(copies);
  });

  test("just now: it is published by the next approval, with no other pass", async () => {
    await copiedBefore("-9 minutes");
    expectPublished(await w.approve());
    expect(passesOver()).toHaveLength(2);
  });
});

test("two approvals of a small dataset at once: a lane that one gives back after the other sent the rest is sent", async () => {
  fill(3);
  w.stage("version/v1.0.0.json", text("{}"));
  w.limits.lanes.files = 1000;
  w.limits.requests = 1;
  await toLanes();
  while (w.lanes()[0]?.done_at === null) {
    await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
  }
  // As it is when an approval has listed the files and gone no further: no lane was sent.
  w.queue.waiting.length = 0;
  w.db.run("UPDATE copy_runs SET sent_at = NULL");
  w.limits.requests = 1000;
  w.limits.inFlight = 1;

  const gate = () => {
    let open = () => {};
    const passed = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, passed };
  };
  const [secondIsIn, firstHasLane, secondIsOver] = [gate(), gate(), gate()];
  // The first call is between two lanes when the second one comes in, and its next lane will fail once.
  w.s3.inject("CopyObject", { status: 403, code: "AccessDenied", times: 1 });
  w.d1 = (d1) =>
    interceptingD1(
      d1,
      (sql) => (sql.startsWith("UPDATE copy_lanes SET lease = ?4") ? secondIsIn.passed : undefined),
      (statements) => {
        if (!statements.some(({ sql }) => sql.includes("SET lease = NULL"))) return;
        firstHasLane.open();
        return secondIsOver.passed;
      },
    );
  const first = w.approve();
  // The second one is spent after one lane, and sends the others.
  w.limits.requests = 1;
  w.d1 = (d1) =>
    interceptingD1(d1, (sql) => {
      if (!sql.trimStart().startsWith("SELECT dataset_id, run_id, pass, lane FROM copy_lanes"))
        return;
      secondIsIn.open();
      return firstHasLane.passed;
    });
  await w.approve();
  w.d1 = null;
  const objects = w.lanes().find((l) => l.folder === "objects" && l.after_key === null);
  expect(objects).toMatchObject({ done_at: null, lease: expect.any(String) });
  expect(w.run()?.sent_at).not.toBeNull();
  const sent = () => w.queue.waiting.map((m) => bodyOf(m).lane as unknown);
  expect(sent().length).toBeGreaterThan(0);
  expect(sent()).not.toContain(objects?.lane);
  secondIsOver.open();
  expect((await first).body.hasMore).toBe(true);
  expect(w.lanes().find((l) => l.lane === objects?.lane)).toMatchObject({ lease: null, tries: 1 });
  expect(sent()).toContain(objects?.lane);
  // Nobody has to come back for the copying to end.
  await w.queue.drain(w.env());
  expect(w.run()?.done_at).not.toBeNull();
  expectPublished(await w.approve());
});

describe("a request that S3 does not answer", () => {
  /** Shorten one of the times that requests are waited for. */
  const shorten = (from: number, to: number) => {
    AbortSignal.timeout = (ms) => real.timeout.call(AbortSignal, ms === from ? to : ms);
  };

  test("a copy is asked for once in a turn, and again in a later one", async () => {
    fill(4);
    w.limits.inFlight = 1;
    await toLanes();
    shorten(10 * 60_000, 1500);
    const message = messageFor("objects");
    w.s3.holdNext("CopyObject", 60_000, 1);
    expect(await w.queue.deliver(message, w.env())).toBe("acked");
    const { lane } = bodyOf(message);
    expect(w.lanes().find((l) => l.lane === lane)).toMatchObject({ tries: 1, done_at: null });
    expect(bodyOf(w.queue.waiting.at(-1)).lane).toBe(lane);
    await w.queue.drain(w.env());
    expectPublished(await w.approve());
  });

  test("a lock is not waited for longer than a minute", async () => {
    fill(4);
    await toLanes();
    // The copies are there and wait for their lock, which is the first PUT that this turn makes.
    for (const key of w.s3.keys(BUCKET, `${FROM}objects/SHA`)) {
      w.s3.putObject(BUCKET, `${TO}${key.slice(FROM.length)}`, at(key)?.data as Uint8Array);
    }
    shorten(60_000, 3000);
    const message = messageFor("objects");
    w.s3.stallNext("PUT", 80_000, 1);
    const began = Date.now();
    await w.queue.deliver(message, w.env());
    expect(Date.now() - began).toBeLessThan(60_000);
    const { lane } = bodyOf(message);
    expect(w.lanes().find((l) => l.lane === lane)).toMatchObject({ tries: 1, lease: null });
    expect(logged.join("\n")).toContain("the copy could not be locked (no answer)");
    await w.queue.drain(w.env());
    expectPublished(await w.approve());
  }, 90_000);
});

test("a lane leaves a connection free for the database", async () => {
  fill(14);
  w.limits.lanes.files = 12;
  await toLanes();
  w.s3.holdNext("CopyObject", 60_000, 12);
  let most = 0;
  let over = false;
  const turn = w.queue.deliver(messageFor("objects"), w.env()).then(() => {
    over = true;
  });
  while (!over) {
    // Time for every one that may be under way to arrive.
    await Bun.sleep(200);
    most = Math.max(most, w.s3.holding());
    w.s3.releaseHolds();
  }
  await turn;
  expect(most).toBe(LANE_IN_FLIGHT);
  await w.queue.drain(w.env());
  expectPublished(await w.approve());
});

test("a file that is replaced costs three requests and one D1 query, as a turn's limit reckons", async () => {
  const count = 30;
  for (let i = 0; i < count; i++) w.stage(`version/v1.0.${i}.json`, text(`{"new": ${i}}`));
  fill(1);
  w.limits.lanes.files = count;
  await toLanes();
  for (let i = 0; i < count; i++) {
    w.s3.putObject(BUCKET, `${TO}version/v1.0.${i}.json`, text(`{"an older one": ${i}}`));
  }
  const message = messageFor("version");
  const before = w.s3.log.length;
  let queries = 0;
  const counted = () => {
    queries += 1;
  };
  w.d1 = (d1) => wrapD1(d1, counted, counted);
  await w.queue.deliver(message, w.env());
  w.d1 = null;
  const requests = w.s3.log.length - before;
  expect(w.s3.calls("CopyObject").filter((c) => c.key.includes("/version/"))).toHaveLength(count);
  // Besides the files: two listings, and the turn's own queries.
  expect(requests).toBeGreaterThanOrEqual(3 * count);
  expect(requests).toBeLessThanOrEqual(3 * count + 4);
  expect(queries).toBeGreaterThanOrEqual(count);
  expect(queries).toBeLessThan(count + 15);
  await w.queue.drain(w.env());
  expectPublished(await w.approve());
});

test("a message that goes to the dead-letter queue is told by one stable line and one point, without a key", async () => {
  fill(6);
  const token = await toLanes();
  const points: Array<{ blobs?: unknown[] }> = [];
  const away = w.env({
    ANALYTICS_ERRORS: {
      writeDataPoint: (point: { blobs?: unknown[] }) => points.push(point),
    } as unknown as AnalyticsEngineDataset,
    DB: null as unknown as D1Database,
  });
  const given = () => logged.filter((line) => line.startsWith("[copy-lanes] message given up"));
  const message = w.queue.waiting.splice(0)[0] as Waiting;
  message.attempts = LANE_MESSAGE_RETRIES;
  expect(await w.queue.deliver(message, away)).toBe("retried");
  expect(given()).toEqual([]);
  expect(points.map((p) => p.blobs?.at(-1))).toEqual(["queue-retry"]);

  const last = w.queue.waiting.splice(0)[0] as Waiting;
  expect(last.attempts).toBe(LANE_MESSAGE_RETRIES + 1);
  expect(await w.queue.deliver(last, away)).toBe("retried");
  expect(given()).toHaveLength(1);
  expect(given()[0]).not.toContain("SHA256E");
  expect(points.map((p) => p.blobs?.at(-1))).toEqual(["queue-retry", "queue-give-up"]);

  // Cloudflare keeps it apart now. The next approval that finds the run quiet sends its lanes again.
  w.queue.waiting.length = 0;
  w.timePasses();
  await w.approve({ s3_promote_continuation_token: token });
  await w.queue.drain(w.env());
  expectPublished(await w.approve());
});
