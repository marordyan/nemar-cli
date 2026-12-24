/**
 * The approval loop of the CLI, unchanged since 0.10.80, against a Worker that copies a publication in lanes
 * (ADR 0195, #3343): it follows the answers to the end, and shows progress that only goes up. The loop and the
 * Worker are the real ones; the queue delivers while the CLI waits (`backend/test/helpers/publishing-world.ts`).
 *
 * CI TIER: unit-pure. Offline.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import "./setup";
import {
  ADMIN_KEY,
  ID,
  type PublishingWorld,
  startPublishingWorld,
  text,
} from "../backend/test/helpers/publishing-world";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { ApiError } from "../src/lib/api/errors";
import { type PublishProgressInfo, approvePublication } from "../src/lib/api/publish";
import { getConfig, setConfig } from "../src/lib/config";

let w: PublishingWorld;
let api: Server;
const before = {
  url: process.env[API_URL_OVERRIDE_ENV],
  delay: process.env.NEMAR_APPROVE_RETRY_DELAY_MS,
  key: getConfig("apiKey"),
};
const real = { log: console.log, error: console.error, warn: console.warn };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
};

beforeEach(async () => {
  for (const level of ["log", "error", "warn"] as const) console[level] = () => {};
  w = await startPublishingWorld();
  api = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch: w.handle });
  process.env[API_URL_OVERRIDE_ENV] = `http://127.0.0.1:${api.port}`;
  process.env.NEMAR_APPROVE_RETRY_DELAY_MS = "0";
  setConfig("apiKey", ADMIN_KEY);
});
afterEach(async () => {
  restore(API_URL_OVERRIDE_ENV, before.url);
  restore("NEMAR_APPROVE_RETRY_DELAY_MS", before.delay);
  setConfig("apiKey", before.key as string);
  api.stop(true);
  await w.stop();
  Object.assign(console, real);
  expect(w.strangers).toEqual([]);
});

/** Approve as `nemar admin dataset publish approve --resume` does. This GitHub refuses the step after the copying. */
async function approve() {
  const progress: PublishProgressInfo[] = [];
  const retried: string[] = [];
  const error = await approvePublication(
    ID,
    true,
    false,
    true,
    (info) => retried.push(info.error),
    (info) => progress.push(info),
  ).then(
    () => null,
    (err) => err,
  );
  expect(error).toBeInstanceOf(ApiError);
  return { error: error as ApiError, step: (error as ApiError).step, progress, retried };
}

test("the CLI follows a publication in lanes to its end", async () => {
  for (let i = 0; i < 20; i++) w.stageData(text(`file number ${i}`));
  for (let i = 0; i < 6; i++) w.stageData(text("four"), `WORM-s4-m${i}--file${i}.edf`);
  // An approval that waits for nothing: however fast the lanes are, it takes several.
  w.limits.lanes.waitMs = 0;
  const running = w.queue.run(() => w.env(), 2);
  const { step, progress } = await approve();
  await running.stop();
  expect(step).toBe("tag_protect");
  expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });

  const shown = progress.flatMap(({ promotion }) => (promotion ? [promotion] : []));
  expect(shown.length).toBeGreaterThan(2);
  const copying = shown.filter(({ pass }) => pass > 0);
  expect(shown.slice(0, shown.length - copying.length).every(({ pass }) => pass === 0)).toBe(true);
  for (const list of [shown.map((p) => p.pass), copying.map((p) => p.done.objects)]) {
    expect(list).toEqual([...list].sort((a, b) => a - b));
  }
  for (const { done, total } of copying) {
    if (total !== null) expect(total.objects).toBe(26);
    expect(done.objects).toBeLessThanOrEqual(26);
  }
});

test("a lane that stopped for good is told once, tried again by the CLI, and the publication ends", async () => {
  const keys = Array.from({ length: 6 }, (_, i) => w.stageData(text(`file number ${i}`)));
  w.limits.lanes.waitMs = 2000;
  // Eight turns of three requests each, and one more. The CLI's next attempt lets the run go on.
  w.s3.inject("CopyObject", {
    status: 403,
    code: "AccessDenied",
    key: `${ID}/objects/${keys[3]}`,
    times: 9,
  });
  const running = w.queue.run(() => w.env(), 2);
  const { step, retried } = await approve();
  await running.stop();
  expect(retried[0]).toContain("copying an object: HTTP 403 AccessDenied");
  expect(retried.filter((said) => said.includes("AccessDenied"))).toHaveLength(1);
  expect(step).toBe("tag_protect");
  expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });
});

describe("a fault that S3 may get over, with waits shorter than the lanes' tries", () => {
  // Every answer between two stops says that it goes on, and the CLI then counts its attempts from the first.
  beforeEach(() => {
    w.limits.lanes.waitMs = 0;
  });
  /**
   * {@link approve} while the queue delivers. `most` is a stop after which the fault is taken away, so that a loop
   * without an end fails the test and does not hang it.
   */
  async function through(most: number) {
    const running = w.queue.run(() => w.env(), 2);
    let stops = 0;
    const progress: PublishProgressInfo[] = [];
    const error = await approvePublication(
      ID,
      true,
      false,
      true,
      ({ error: said }) => {
        // The step after the copying fails too, because this GitHub does not know it.
        if (!said.includes("HTTP 403")) return;
        stops += 1;
        if (stops === most) w.s3.clearFaults();
      },
      (info) => progress.push(info),
    ).then(
      () => null,
      (err) => err,
    );
    await running.stop();
    expect(error).toBeInstanceOf(ApiError);
    return { error: error as ApiError, stops, progress };
  }

  test("one that never passes, at a file: the CLI ends, and says what it was and how to go on", async () => {
    const keys = Array.from({ length: 6 }, (_, i) => w.stageData(text(`file number ${i}`)));
    const key = `${ID}/objects/${keys[3]}`;
    w.s3.inject("CopyObject", { status: 403, code: "AccessDenied", key });
    const { error, stops, progress } = await through(12);
    // One stop with progress before it at the most, and then as many without as there may be.
    expect(stops).toBeLessThanOrEqual(3);
    expect(stops).toBeGreaterThanOrEqual(2);
    expect(progress.length).toBeGreaterThan(stops);
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain("copying an object: HTTP 403 AccessDenied");
    expect(error.message).toContain("approving again with --resume goes on from here");
    expect(w.row()).toEqual({ storage_location: "promoting", visibility: "private" });
    // Once the cause is gone, a person's next approval ends it.
    w.s3.clearFaults();
    expect((await through(1)).error.step).toBe("tag_protect");
    expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });
  });

  test("one that never passes, in the look before the first copy: the same", async () => {
    for (let i = 0; i < 9; i++) w.stageData(text("four"), `WORM-s4-m${i}--file${i}.edf`);
    const key = `prepublish/${ID}/objects/WORM-s4-m7--file7.edf`;
    w.s3.inject("HeadObject", { status: 403, code: "AccessDenied", key });
    const { error, stops } = await through(12);
    expect(stops).toBe(2);
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain("HTTP 403");
    expect(error.message).toContain("--resume");
    expect(w.row()).toEqual({ storage_location: "prepublish", visibility: "private" });
  });

  test("one that passes after two stops: the publication ends", async () => {
    const keys = Array.from({ length: 6 }, (_, i) => w.stageData(text(`file number ${i}`)));
    const key = `${ID}/objects/${keys[3]}`;
    w.s3.inject("CopyObject", { status: 403, code: "AccessDenied", key });
    const { error, stops } = await through(2);
    expect(stops).toBe(2);
    expect(error.step).toBe("tag_protect");
    expect(w.row()).toEqual({ storage_location: "public", visibility: "public" });
  });
});

test("publish status prints how far the copying is, and what to do when nobody works on it", async () => {
  for (let i = 0; i < 6; i++) w.stageData(text(`file ${i}`));
  let token: string | undefined;
  while (w.run()?.stage !== "copy") {
    const { body } = await w.approve({ s3_promote_continuation_token: token });
    token = body.s3_promote_continuation_token;
    if (w.run()?.stage !== "copy") await w.queue.drain(w.env());
  }
  await w.queue.deliver(w.queue.waiting.shift() as never, w.env());
  const config = mkdtempSync(join(tmpdir(), "nemar-lanes-cli-"));
  writeFileSync(
    join(config, "config.json"),
    JSON.stringify({
      activeAccount: "lanes",
      accounts: { lanes: { apiKey: ADMIN_KEY, apiUrl: process.env[API_URL_OVERRIDE_ENV] } },
    }),
  );
  const print = async () => {
    const child = Bun.spawn(
      ["bun", "run", join(import.meta.dir, "../src/index.ts"), "dataset", "publish", "status", ID],
      {
        env: {
          ...process.env,
          NEMAR_CONFIG_DIR: config,
          NEMAR_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          FORCE_COLOR: undefined,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited, err).toBe(0);
    return out;
  };
  try {
    const going = await print();
    expect(going).toContain("Moving to public storage: running");
    expect(going).toMatch(/^ {4}Pass 1: 3 files, 18 B of 6 files, 36 B$/m);
    expect(going).not.toContain("Nobody has worked on it");
    w.timePasses();
    expect(await print()).toContain(
      `Nobody has worked on it for some minutes. An administrator goes on with it: nemar admin dataset publish approve ${ID} --resume`,
    );
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});
