/**
 * What an approval has to do with the lanes a publication is copied in (ADR 0195, #3343): it begins them, waits,
 * reports, tells what stopped them, and ends the promotion; and what a denial, a deletion and S3's 503 do to them.
 * The lanes themselves are `copy-lanes.test.ts`.
 *
 * CI TIER: unit-pure. Offline: a request to any other host answers 503 here, and is a failure.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { annexMarkerKey } from "../../shared/storage-location.js";
import { LANE_TRIES } from "../src/services/copy-lanes-record";
import { deleteDatasetCascade } from "../src/services/deletion";
import { failingD1, yieldingD1 } from "./helpers/d1";
import type { Waiting } from "./helpers/driven-queue";
import {
  type Answer,
  BUCKET,
  FROM,
  ID,
  MIB,
  type PublishingWorld,
  TO,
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
const fill = (count: number) =>
  Array.from({ length: count }, (_, i) => w.stageData(text(`file ${i}`)));
const asked = (op: "CopyObject" | "HeadObject" | "ListObjectsV2" | "UploadPartCopy") =>
  w.s3.opCount(op);

function expectPublished(answer: Answer): void {
  expect(answer.body.step, JSON.stringify(answer.body)).toBe("tag_protect");
  expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });
  for (const key of w.s3.keys(BUCKET, FROM).filter((k) => at(k))) {
    const to = `${TO}${key.slice(FROM.length)}`;
    expect(at(to) && Bun.hash(at(to)?.data as Uint8Array), to).toBe(
      Bun.hash(at(key)?.data as Uint8Array),
    );
    const isData = to.startsWith(`${TO}objects/`) && to !== annexMarkerKey(TO);
    expect(at(to)?.lock?.mode, to).toBe(isData ? "GOVERNANCE" : undefined);
  }
  expect([w.run(), w.lanes()]).toEqual([null, []]);
}

/** Approve and deliver until the run is one of `stage`; the token of the last answer. */
async function until(stage: "check" | "copy"): Promise<string> {
  let token: string | undefined;
  for (let i = 0; i < 20; i++) {
    const answer = await w.approve({ s3_promote_continuation_token: token });
    expect(answer.body.hasMore, JSON.stringify(answer.body)).toBe(true);
    token = answer.body.s3_promote_continuation_token as string;
    if (w.run()?.stage === stage) return token;
    await w.queue.drain(w.env());
  }
  throw new Error("it never was");
}
/** Files that S3 has to be asked about one by one before the row changes: their key has no digest. */
const fillUndigested = (count: number) => {
  for (let i = 0; i < count; i++) w.stageData(text("four"), `WORM-s4-m${i}--file${i}.edf`);
};

/** The write number `nth` to the rows of a run and its lanes fails, once; `hit` says whether it came to that. */
function failWrite(when: "before" | "after", nth: number): { hit: boolean } {
  const state = { hit: false };
  let writes = 0;
  w.d1 = (d1) =>
    failingD1(d1, when, (sql) => {
      if (!/\b(INSERT|UPDATE|DELETE)\b[^;]*\bcopy_(runs|lanes)\b/.test(sql)) return false;
      writes += 1;
      if (writes === nth) state.hit = true;
      return writes === nth;
    });
  return state;
}
/** Approve as the CLI does, and again after an error, delivering in between, until `there` says yes. */
async function untilThere(
  what: string,
  token: "s3_promote_continuation_token" | "s3_lock_continuation_token",
  there: () => boolean,
): Promise<void> {
  let given: unknown;
  for (let calls = 0; calls < 40; calls++) {
    const { status, body } = await w.approve({ [token]: given });
    if (there()) {
      w.d1 = null;
      return;
    }
    // Under way, or an error that is asked again after: never one that a person has to do something about.
    expect(status === 200 || status >= 500, `${what}: ${JSON.stringify(body)}`).toBe(true);
    given = body[token] ?? given;
    await w.queue.drain(w.env());
    if (calls % 4 === 3) w.timePasses();
  }
  throw new Error(`${what}: it did not end`);
}

describe("an approval", () => {
  test("of a dataset that is one lane's work does it in its own call, with no message", async () => {
    w.limits.lanes.files = 1000;
    fill(12);
    w.stage("version/v1.0.0.json", text("{}"));
    expectPublished(await w.approve());
    expect(w.queue.sent).toEqual([]);
    expect(w.promotion()?.finished_at).not.toBeNull();
  });

  test("of one that is, but takes more than a call, leaves the rest to the queue", async () => {
    w.limits.lanes.files = 1000;
    w.limits.requests = 12;
    w.limits.inFlight = 1;
    fill(12);
    await until("copy");
    expect(w.queue.waiting.length).toBeGreaterThan(0);
    const before = asked("CopyObject");
    expect(before).toBeLessThan(12);
    await w.queue.drain(w.env());
    expect(w.run()?.done_at).not.toBeNull();
    expectPublished(await w.approve());
  });

  test("that goes away changes nothing: the lanes run to the end, and the next one finds the copy done", async () => {
    fill(12);
    await until("copy");
    await w.queue.drain(w.env(), { atOnce: 4 });
    expect(w.run()).toMatchObject({ stage: "copy", pass: 2 });
    expect(w.run()?.done_at).not.toBeNull();
    // Only the approval ends the promotion.
    expect(w.row()).toEqual({ storage_location: "promoting", visibility: "private" });
    const before = asked("CopyObject");
    expectPublished(await w.approve());
    expect(asked("CopyObject")).toBe(before);
  });

  test("waits for news no longer than it may, and less when the copying ends", async () => {
    w.limits.lanes.waitMs = 400;
    fill(6);
    const token = await until("copy");
    const began = Date.now();
    expect((await w.approve({ s3_promote_continuation_token: token })).body.hasMore).toBe(true);
    expect(Date.now() - began).toBeGreaterThanOrEqual(400);
    w.limits.lanes.waitMs = 60_000;
    const running = w.queue.run(() => w.env(), 4);
    expectPublished(await w.approve({ s3_promote_continuation_token: token }));
    await running.stop();
  });

  test("sends the lanes again when nobody works on them, once, and not while a slow one does", async () => {
    fill(6);
    const token = await until("copy");
    const lanes = w.queue.waiting.length;
    const again = () => w.approve({ s3_promote_continuation_token: token });
    const taken = w.queue.waiting.splice(0);
    await again();
    expect(w.queue.waiting).toEqual([]);

    // Two minutes on, one of them is still copying: its lease has been renewed, and it is not dead.
    w.timePasses();
    w.db.run(
      "UPDATE copy_lanes SET lease = 'slow', lease_until = datetime('now', '+1 minutes') WHERE lane = 1",
    );
    await again();
    expect(w.queue.waiting).toEqual([]);

    // Now that one is dead too. Two approvals look at once, and one sends.
    w.timePasses();
    w.d1 = yieldingD1;
    await Promise.all([again(), again()]);
    w.d1 = null;
    expect(w.queue.waiting).toHaveLength(lanes);
    await again();
    expect(w.queue.waiting).toHaveLength(lanes);
    // The first ones were only late.
    w.queue.waiting.push(...taken);
    await w.queue.drain(w.env(), { atOnce: 3 });
    expectPublished(await again());
  });

  test("two at once end in one promotion", async () => {
    fill(9);
    const running = w.queue.run(() => w.env(), 4);
    w.limits.lanes.waitMs = 200;
    const through = async () => {
      let token: string | undefined;
      for (;;) {
        const answer = await w.approve({ s3_promote_continuation_token: token });
        if (!answer.body.hasMore) return answer;
        token = answer.body.s3_promote_continuation_token;
      }
    };
    for (const answer of await Promise.all([through(), through()])) {
      expect(answer.body.step, JSON.stringify(answer.body)).toBe("tag_protect");
    }
    await running.stop();
    await w.queue.drain(w.env());
    expectPublished(await w.approve());
    expect(
      w.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dataset_promoted'").get(),
    ).toEqual({ n: 1 });
  });

  test("something left outside the folders: the files are all looked at again after it was put in its place", async () => {
    fill(4);
    const token = await until("copy");
    await w.queue.drain(w.env());
    w.stage("stray.txt", text("stray"));
    const stopped = await w.approve({ s3_promote_continuation_token: token });
    expect(stopped.body.promotion).toEqual({ phase: "objects", key: `${FROM}stray.txt` });
    expect(w.run()).toBeNull();
    w.s3.putDeleteMarker(BUCKET, `${FROM}stray.txt`);
    w.stage("qa/stray.txt", text("stray"));
    expectPublished(await w.publish());
    expect(at(`${TO}qa/stray.txt`)).toBeDefined();
  });
});

describe("one lane of many", () => {
  test("a corrupted copy stops the run, is named, and what the others did is kept", async () => {
    const keys = fill(9).sort();
    const bad = keys[5] as string;
    const token = await until("copy");
    w.s3.corruptNextCopy("bytes", `${TO}objects/${bad}`);
    await w.queue.drain(w.env(), { atOnce: 3 });
    expect(at(`${TO}objects/${bad}`)).toBeUndefined();
    const copied = keys.filter((key) => at(`${TO}objects/${key}`)?.lock);
    expect(copied.length).toBeGreaterThan(3);

    // Said to the caller who was following it, in the words of before, and by `publish status` to nobody's asking.
    const status = await w.call("GET", `/datasets/${ID}/publish/status`);
    const named = { phase: "objects", key: `${FROM}objects/${bad}` };
    expect(status.body.promotion).toMatchObject({ state: "stopped", pass: 1, ...named });
    const told = await w.approve({ s3_promote_continuation_token: token });
    expect(told.status).toBe(409);
    expect(told.body).toMatchObject({ code: "promotion_stopped", promotion: named });
    expect(told.body.error).toContain("does not pass by itself");
    expect(told.body.error).not.toContain(bad);
    expect(w.request().last_error).toBe(told.body.error as string);

    expectPublished(await w.publish());
    for (const key of copied) {
      expect(w.s3.versions(BUCKET, `${TO}objects/${key}`), key).toHaveLength(1);
    }
  });

  test("a source that changes under it is copied as it is now, by the next pass", async () => {
    fill(5);
    const busy = "version/v1.0.0.json";
    w.stage(busy, text("before"));
    await until("copy");
    const done = asked("CopyObject");
    for (let nth = 1; nth <= 12; nth++) {
      w.s3.beforeOp("CopyObject", () => nth === 6 && w.stage(busy, text("after!")), done + nth);
    }
    await w.queue.drain(w.env());
    expectPublished(await w.approve());
    expect(new TextDecoder().decode(at(`${TO}${busy}`)?.data)).toBe("after!");
  });

  test("of several that stop, the one with the lowest key is told, and the others end at their next turn", async () => {
    const keys = fill(9).sort();
    const [low, high] = [keys[1] as string, keys[7] as string];
    const token = await until("copy");
    for (const key of [low, high]) w.s3.corruptNextCopy("bytes", `${TO}objects/${key}`);
    const lane = (key: string) =>
      w
        .lanes()
        .find(
          (l) => l.folder === "objects" && String(l.until_key ?? "~") >= `${FROM}objects/${key}`,
        )?.lane;
    const take = (n: unknown) => {
      const i = w.queue.waiting.findIndex((m) => (m.body as { lane: number }).lane === n);
      return w.queue.waiting.splice(i, 1)[0] as Waiting;
    };
    // The higher one first, while the lower one is under way.
    const [first, second] = [take(lane(high)), take(lane(low))];
    w.s3.holdNext("CopyObject", 60_000, 1);
    const slow = w.queue.deliver(second, w.env());
    while (w.s3.holding() === 0) await Bun.sleep(1);
    await w.queue.deliver(first, w.env());
    expect(w.run()?.stopped_key).toBe(`${FROM}objects/${high}`);
    const before = asked("CopyObject");
    await w.queue.drain(w.env());
    expect(asked("CopyObject")).toBe(before);
    w.s3.releaseHolds();
    await slow;
    expect(w.run()?.stopped_key).toBe(`${FROM}objects/${low}`);
    const told = await w.approve({ s3_promote_continuation_token: token });
    expect(told.body.promotion?.key).toBe(`${FROM}objects/${low}`);
    expectPublished(await w.publish());
  });

  test("two copies in parts at once, each with its own record, cut off and taken up again", async () => {
    w.limits.lanes.files = 1;
    w.limits.inFlight = 1;
    w.limits.lanes.turnRequests = 4;
    const big = [6, 7].map((n) => w.stageData(new Uint8Array(21 * MIB).fill(n)));
    await until("copy");
    let together = 0;
    for (let i = 0; i < 60 && w.queue.waiting.length > 0; i++) {
      const round = w.queue.waiting.splice(0);
      await Promise.all(round.map((m) => w.queue.deliver(m, w.env())));
      const open = w.lanes().filter((l) => l.multipart !== null);
      together = Math.max(together, open.length);
      const ids = open.map((l) => JSON.parse(l.multipart as string));
      expect(new Set(ids.map((m) => m.upload_id)).size).toBe(open.length);
      for (const [n, l] of open.entries()) {
        expect(String(ids[n].key) > String(l.after_key ?? "")).toBe(true);
      }
    }
    expect(together).toBe(2);
    expect(w.s3.opCount("CreateMultipartUpload")).toBe(2);
    expect(w.s3.calls("UploadPartCopy").filter((c) => c.status === 200)).toHaveLength(10);
    expectPublished(await w.approve());
    for (const key of big) expect(at(`${TO}objects/${key}`)?.data.length).toBe(21 * MIB);
  });
});

describe("the look before the row changes", () => {
  test("runs in lanes, copies nothing, and leaves the row and the request as they were", async () => {
    fillUndigested(10);
    const token = await until("check");
    expect(w.lanes().length).toBeGreaterThan(3);
    const answer = await w.approve({ s3_promote_continuation_token: token });
    expect(answer.body).toMatchObject({ step: "s3_promote", hasMore: true, s3_promote_pass: 0 });
    expect(answer.body.s3_promote_total).toBeNull();
    expect(w.row()).toEqual({ storage_location: "prepublish", visibility: "private" });
    expect(w.request().current_step).toBeNull();
    expect(asked("CopyObject")).toBe(0);
    expectPublished(await w.publish());
  });

  test("a denial ends it: its lanes notice at their next turn, and its rows go", async () => {
    fillUndigested(10);
    await until("check");
    await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
    w.db.run("UPDATE publication_requests SET updated_at = datetime('now', '-1 hour')");
    const denied = await w.call("POST", `/admin/publish/${ID}/deny`, { reason: "a stated reason" });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    const before = w.s3.log.length;
    expect(w.queue.waiting.length).toBeGreaterThan(1);
    await w.queue.drain(w.env());
    expect(w.s3.log.length).toBe(before);
    expect([w.run(), w.lanes()]).toEqual([null, []]);
    expect(w.row()).toEqual({ storage_location: "prepublish", visibility: "private" });
  });

  test("another request does not take over what was looked at for one that was denied", async () => {
    fillUndigested(6);
    await until("check");
    const first = w.run()?.run_id;
    w.db.run("UPDATE publication_requests SET status = 'denied'");
    w.db.run(
      "INSERT INTO publication_requests (dataset_id, status, requested_by, requested_at, steps_completed, identifier_screen_status) SELECT dataset_id, 'requested', requested_by, datetime('now', '+1 seconds'), '[]', 'exempt' FROM publication_requests",
    );
    const { markDatasetScreensClean } = await import("./helpers/identifier-screen");
    markDatasetScreensClean(w.db, ID);
    const { id } = w.db.query("SELECT MAX(id) AS id FROM publication_requests").get() as {
      id: number;
    };
    // It begins a look of its own at once, and does not first wait for the end of the other one's.
    const answer = await w.approve();
    expect(answer.body.hasMore, JSON.stringify(answer.body)).toBe(true);
    expect(w.run()).toMatchObject({ stage: "check", request_id: id });
    expect(w.run()?.run_id).not.toBe(first as string);
    expectPublished(await w.publish());
  });

  test("one that ended long ago is done again: files can have been sent since", async () => {
    fill(6);
    await until("check");
    await w.queue.drain(w.env());
    expect(w.run()?.done_at).not.toBeNull();
    w.db.run("UPDATE copy_runs SET done_at = datetime('now', '-16 minutes')");
    const short = w.stageData(text("cut"), "WORM-s9-m1--cut.edf");
    const token = await until("check");
    await w.queue.drain(w.env());
    const refused = await w.approve({ s3_promote_continuation_token: token });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "promotion_file_not_right",
      promotion: { key: `${FROM}objects/${short}` },
    });
    expect(w.row().storage_location).toBe("prepublish");
  });

  test.each(["before", "after"] as const)(
    "a database that fails at any one of its writes, %s it took effect: every file is looked at in the end",
    async (when) => {
      fillUndigested(5);
      const files = w.s3.keys(BUCKET, `${FROM}objects/WORM`);
      expect(files).toHaveLength(5);
      const bucket = w.s3.snapshot();
      // The listing takes several turns too, and no call ends anything by itself.
      w.limits.requests = 1;
      w.limits.lanes.files = 2;
      w.limits.lanes.turnRequests = 2;
      w.s3.setPageSize(2);
      let failures = 0;
      for (let nth = 1; ; nth++) {
        w.again(bucket);
        const before = w.s3.log.length;
        const cut = failWrite(when, nth);
        await untilThere(
          `write ${nth}`,
          "s3_promote_continuation_token",
          () => w.row().storage_location !== "prepublish",
        );
        const seen = new Set(
          w.s3.log.slice(before).flatMap(({ op, key }) => (op === "HeadObject" ? [key] : [])),
        );
        expect(
          files.filter((key) => !seen.has(key)),
          `write ${nth}`,
        ).toEqual([]);
        expect(w.row(), `write ${nth}`).toMatchObject({ storage_location: "promoting" });
        if (!cut.hit) break;
        failures += 1;
      }
      expectPublished(await w.publish());
      expect(failures).toBeGreaterThan(15);
    },
    300_000,
  );

  test("a file that is not right, in one lane of many: refused, and looked at anew after it was sent again", async () => {
    fill(8);
    w.stageData(text("cut"), "WORM-s4-m1--short.edf");
    const refused = await w.publish();
    expect(refused.body).toMatchObject({ code: "promotion_file_not_right" });
    expect(refused.body.promotion?.key).toBe(`${FROM}objects/WORM-s4-m1--short.edf`);
    expect(w.row().storage_location).toBe("prepublish");
    expect(asked("CopyObject")).toBe(0);
    w.stageData(text("full"), "WORM-s4-m1--short.edf");
    expectPublished(await w.publish());
  });
});

describe("S3 says 503 SlowDown", () => {
  test("now and then: asked again inside the turn, and counted", async () => {
    fill(8);
    await until("copy");
    w.s3.inject("CopyObject", { status: 503, code: "SlowDown", times: 5 });
    w.s3.inject("PutObjectRetention", { status: 503, code: "SlowDown", times: 5 });
    await w.queue.drain(w.env());
    const [line] = logged.filter((l) => l.includes("copy pass 1 over"));
    expect(line).toMatch(
      /: copy pass 1 over: 8 files, 48 bytes, 8 copied or changed, \d+ s, \d+ lanes, 10 retries$/,
    );
    expect(line).not.toContain("SHA256E");
    expectPublished(await w.approve());
    expect(w.promotion()?.copy_seconds).toBeNumber();
  });

  test("for longer than a turn: the lane is given back with its cursor and a delay, and nothing is told", async () => {
    const keys = fill(3).sort();
    w.limits.inFlight = 1;
    const token = await until("copy");
    const blocked = `${TO}objects/${keys[1]}`;
    w.s3.inject("CopyObject", { status: 503, code: "SlowDown", key: blocked, times: 8 });
    const [message] = w.queue.waiting.splice(0, 1);
    await w.queue.deliver(message as Waiting, w.env());
    const lane = w.lanes().find((l) => l.lane === 1);
    expect(lane).toMatchObject({ cursor: `${FROM}objects/${keys[0]}`, tries: 1, lease: null });
    const back = w.queue.waiting.at(-1);
    expect(back?.delaySeconds).toBeGreaterThan(0);
    expect(back?.attempts).toBe(1);
    const answer = await w.approve({ s3_promote_continuation_token: token });
    expect(answer.body.hasMore, JSON.stringify(answer.body)).toBe(true);
    await w.queue.drain(w.env());
    expect(w.s3.versions(BUCKET, `${TO}objects/${keys[0]}`)).toHaveLength(1);
    expectPublished(await w.approve());
  });

  test("without end: told after a limit of turns, and gone on with from there", async () => {
    const keys = fill(4);
    const token = await until("copy");
    const blocked = `${TO}objects/${keys[2]}`;
    w.s3.inject("CopyObject", { status: 503, code: "SlowDown", key: blocked });
    const delivered = await w.queue.drain(w.env());
    expect(delivered).toBeLessThan(w.lanes().length + LANE_TRIES + 1);
    const told = await w.approve({ s3_promote_continuation_token: token });
    expect(told.status).toBe(500);
    expect(told.body).toMatchObject({ promotion: { key: `${FROM}objects/${keys[2]}` } });
    expect(told.body.error).toContain("HTTP 503 SlowDown");
    expect(told.body.error).toContain("goes on from here");
    w.s3.clearFaults();
    // As the CLI does after such an answer, with the token it has.
    const next = await w.approve({ s3_promote_continuation_token: token });
    expect(next.body.hasMore, JSON.stringify(next.body)).toBe(true);
    await w.queue.drain(w.env());
    expectPublished(await w.approve());
  });
});

test("publish status says the pass, how much is done of how much, and when nobody works on it", async () => {
  fill(6);
  await until("copy");
  await w.queue.deliver(w.queue.waiting.shift() as Waiting, w.env());
  const status = async () => (await w.call("GET", `/datasets/${ID}/publish/status`)).body.promotion;
  expect(await status()).toEqual({
    state: "running",
    phase: null,
    key: null,
    reason: null,
    pass: 1,
    done: { objects: 3, bytes: 18 },
    total: { objects: 6, bytes: 36 },
    quiet: false,
  });
  w.timePasses();
  expect(await status()).toMatchObject({ state: "running", quiet: true });
});

test("a dataset deleted with lanes under way: its rows go, and its messages find nothing", async () => {
  fill(6);
  await until("copy");
  const waiting = w.queue.waiting.splice(0);
  await deleteDatasetCascade(w.env().DB, w.env({ ENVIRONMENT: "production" }), ID, {
    skipS3: true,
  });
  expect(w.db.query("SELECT COUNT(*) AS n FROM datasets WHERE dataset_id = ?").get(ID)).toEqual({
    n: 0,
  });
  expect([w.run(), w.lanes()]).toEqual([null, []]);
  const before = w.s3.log.length;
  for (const m of waiting) expect(await w.queue.deliver(m, w.env())).toBe("acked");
  expect(w.s3.log.length).toBe(before);
});

describe("the lock step", () => {
  const EARLIER =
    "ci_check enrichment_check s3_promote s3_public_read repo_public tag_protect doi_create update_metadata update_readme add_license create_tag create_release upload_to_zenodo publish_doi version_doi";
  /** The publication has come to `s3_lock`; `promoted` by this request, or public all along. */
  const atLockStep = (promoted: boolean) => {
    w.db.run("UPDATE datasets SET storage_location = 'public', visibility = 'public'");
    w.db
      .query("UPDATE publication_requests SET status = 'approving', steps_completed = ?")
      .run(JSON.stringify(EARLIER.split(" ")));
    if (promoted) {
      w.db
        .query(
          "INSERT INTO dataset_promotions (dataset_id, run_id, started_at, finished_at) VALUES (?, 'r', datetime('now'), datetime('now', '+1 seconds'))",
        )
        .run(ID);
    }
    for (let i = 0; i < 10; i++) {
      w.s3.putObject(BUCKET, `${TO}objects/WORM-s4-m${i}--f${i}.edf`, text("four"));
    }
  };
  const lockedNow = () =>
    w.s3.keys(BUCKET, `${TO}objects/`).filter((k) => at(k)?.lock?.mode === "GOVERNANCE").length;

  test("after a promotion runs in lanes, answers in the fields of before, and adds up", async () => {
    atLockStep(true);
    let token: string | undefined;
    let [counted, total, calls] = [0, undefined as number | undefined, 0];
    let last: Answer;
    for (;;) {
      last = await w.approve({ s3_lock_continuation_token: token, s3_lock_total: total });
      calls += 1;
      counted += last.body.s3_lock_batch_count ?? 0;
      total = last.body.s3_lock_total ?? total;
      if (!last.body.hasMore) break;
      expect(last.body.step).toBe("s3_lock");
      token = last.body.s3_lock_continuation_token;
      expect(token).toBeString();
      for (const m of w.queue.waiting.splice(0, 2)) await w.queue.deliver(m, w.env());
    }
    expect(calls).toBeGreaterThan(2);
    expect({ counted, total }).toEqual({ counted: 10, total: 10 });
    expect(lockedNow()).toBe(10);
    // Each of them asked for once, and by the lanes.
    expect(w.s3.opCount("PutObjectRetention")).toBe(10);
    expect(JSON.parse(w.request().steps_completed as string)).toContain("s3_lock");
    expect([w.run(), w.lanes()]).toEqual([null, []]);
  });

  test("an object that cannot be locked: told as before, without its name in the words", async () => {
    atLockStep(true);
    const key = `${TO}objects/WORM-s4-m5--f5.edf`;
    w.s3.inject("PutObjectRetention", { status: 400, code: "InvalidRequest", key });
    const first = await w.approve();
    await w.queue.drain(w.env());
    const token = first.body.s3_lock_continuation_token;
    const failed = await w.approve({ s3_lock_continuation_token: token });
    expect(failed.status).toBe(500);
    expect(failed.body).toMatchObject({ step: "s3_lock", details: { failed: [{ key }] } });
    expect(failed.body.error).toStartWith("S3 lock partially failed: ");
    expect(failed.body.error).not.toContain("WORM");
    expect(w.request().last_error).not.toContain("WORM");
    w.s3.clearFaults();
    await w.approve({ s3_lock_continuation_token: token });
    await w.queue.drain(w.env());
    await w.approve({ s3_lock_continuation_token: token });
    expect(lockedNow()).toBe(10);
    expect(JSON.parse(w.request().steps_completed as string)).toContain("s3_lock");
  });

  test("with the queue taken away between two calls: a token of the lanes is not sent to S3", async () => {
    atLockStep(true);
    const first = await w.approve();
    const token = first.body.s3_lock_continuation_token;
    expect(token).toStartWith("lanes:");
    w.bound = false;
    const asked: string[] = [];
    const send = globalThis.fetch;
    globalThis.fetch = ((input: Request, init?: RequestInit) => {
      const from = new URL(input.url ?? String(input)).searchParams.get("continuation-token");
      if (from !== null) asked.push(from);
      return send(input, init);
    }) as typeof fetch;
    const answer = await w.approve({
      s3_lock_continuation_token: token,
      s3_lock_total: first.body.s3_lock_total,
    });
    globalThis.fetch = send;
    expect(asked).toEqual([]);
    expect(answer.body.step, JSON.stringify(answer.body)).not.toBe("s3_lock");
    expect(JSON.parse(w.request().steps_completed as string)).toContain("s3_lock");
    expect(lockedNow()).toBe(10);
  });

  test.each(["before", "after"] as const)(
    "a database that fails at any one of its writes, %s it took effect: every object is locked in the end",
    async (when) => {
      w.limits.requests = 1;
      w.limits.lanes.turnRequests = 2;
      const bucket = w.s3.snapshot();
      let failures = 0;
      for (let nth = 1; ; nth++) {
        w.again(bucket);
        atLockStep(true);
        const cut = failWrite(when, nth);
        await untilThere(`write ${nth}`, "s3_lock_continuation_token", () =>
          JSON.parse(w.request().steps_completed as string).includes("s3_lock"),
        );
        expect(lockedNow(), `write ${nth}`).toBe(10);
        if (!cut.hit) break;
        failures += 1;
      }
      expect(failures).toBeGreaterThan(10);
    },
    300_000,
  );

  test("of a dataset that was public before stays as it is, with the queue or without", async () => {
    atLockStep(false);
    // An earlier publication may have promoted it; this request did not.
    w.db
      .query(
        "INSERT INTO dataset_promotions (dataset_id, run_id, started_at, finished_at) VALUES (?, 'r', datetime('now', '-9 days'), datetime('now', '-8 days'))",
      )
      .run(ID);
    const answer = await w.approve();
    expect(answer.body.step).not.toBe("s3_lock");
    expect(w.queue.sent).toEqual([]);
    expect(w.run()).toBeNull();
    expect(lockedNow()).toBe(10);
  });
});

test("the answers have the fields and types of those without the queue, for CLI 0.10.80", async () => {
  // `null` is an object here, which `s3_promote_total` may be: the CLI then shows no total.
  const shape = (answer: Answer) =>
    Object.fromEntries(
      Object.entries(answer.body).map(([k, v]) => [k, Array.isArray(v) ? "array" : typeof v]),
    );
  const seen: Record<string, unknown>[] = [];
  for (const bound of [false, true]) {
    await w.stop();
    w = await startPublishingWorld();
    w.bound = bound;
    w.limits.requests = 4;
    fillUndigested(10);
    const check = await w.approve();
    let answer = check;
    while (answer.body.hasMore && answer.body.s3_promote_pass === 0) {
      await w.queue.drain(w.env());
      answer = await w.approve({
        s3_promote_continuation_token: answer.body.s3_promote_continuation_token,
      });
    }
    seen.push({ check: shape(check), copy: shape(answer) });
    expect(answer.body.s3_promote_pass).toBe(1);
  }
  expect(seen[1]).toEqual(seen[0] as Record<string, unknown>);
});
