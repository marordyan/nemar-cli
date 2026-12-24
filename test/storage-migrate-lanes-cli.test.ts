/**
 * `nemar admin storage migrate`, whose loop is unchanged since 0.10.80, against a Worker that copies the files in
 * lanes (ADR 0195, #3343): it repeats the call until the copying is over, tells what stopped it, and takes the move
 * back while the lanes are at work. The command and the Worker are the real ones; the queue delivers while the
 * command waits (`backend/test/helpers/moving-dataset.ts`). With a real git-annex, and without the queue, it is
 * `storage-migrate-cli.test.ts`.
 *
 * CI TIER: unit-pure. Offline.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Server } from "bun";
import "./setup";
import {
  API_KEY,
  type MovingWorld,
  startMovingWorld,
} from "../backend/test/helpers/moving-dataset";
import { BUCKET, sha256Key, text } from "../backend/test/helpers/promoted-dataset";
import { storageMigrateCommand } from "../src/commands/admin-storage-migrate";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { getConfig, setConfig } from "../src/lib/config";

const ID = "nm098704";
const NEW = `prepublish/${ID}/`;
const FILES = 20;

let w: MovingWorld;
let api: Server;
let said: string[];
const before = { url: process.env[API_URL_OVERRIDE_ENV], key: getConfig("apiKey") };
const real = { log: console.log, error: console.error, warn: console.warn };

beforeEach(async () => {
  said = [];
  for (const level of ["log", "error", "warn"] as const) {
    console[level] = (...args: unknown[]) => said.push(args.map(String).join(" "));
  }
  w = await startMovingWorld();
  w.bound = true;
  w.limits = { lanes: { files: 3, waitMs: 20, pollMs: 1, retryMs: 1 } };
  api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: (request) => w.handle(request),
  });
  process.env[API_URL_OVERRIDE_ENV] = `http://127.0.0.1:${api.port}`;
  setConfig("apiKey", API_KEY);
  w.legacy(
    ID,
    Object.fromEntries(
      Array.from({ length: FILES }, (_, i) => {
        const data = text(`file number ${i}`);
        return [`objects/${sha256Key(data)}`, data];
      }),
    ),
  );
});
afterEach(() => {
  if (before.url === undefined) Reflect.deleteProperty(process.env, API_URL_OVERRIDE_ENV);
  else process.env[API_URL_OVERRIDE_ENV] = before.url;
  setConfig("apiKey", before.key as string);
  process.exitCode = 0;
  api.stop(true);
  const { exposed, strangers } = w;
  w.stop();
  Object.assign(console, real);
  expect(exposed).toEqual([]);
  expect(strangers).toEqual([]);
});

/** Run the command; what it printed and its exit code. The options of the run before are not kept. */
async function migrate(...options: string[]): Promise<{ output: string; exit: number }> {
  said = [];
  process.exitCode = 0;
  for (const option of storageMigrateCommand.options) {
    storageMigrateCommand.setOptionValue(option.attributeName(), undefined);
  }
  await storageMigrateCommand.parseAsync([ID, "--apply", "--confirm", ID, ...options], {
    from: "user",
  });
  return { output: said.join("\n"), exit: Number(process.exitCode ?? 0) };
}
const copied = () => w.live(`${NEW}objects/SHA`).length;

test("the command follows the lanes to the end of the copying", async () => {
  expect((await migrate()).output).toContain("It takes no uploads now");
  w.later(ID, 3);
  const running = w.queue.run(() => w.bindings(), 2);
  const { output, exit } = await migrate();
  await running.stop();
  expect(exit, output).toBe(0);
  expect(output).toContain("It is stored under prepublish/ now");
  expect(w.queue.sent.length).toBeGreaterThan(5);
  expect(w.where(ID).storage_location).toBe("prepublish");
  expect(copied()).toBe(FILES);
});

test("what stopped a lane while nobody waited is told once, and the same command goes on", async () => {
  await migrate();
  w.later(ID, 3);
  const [key] = w.live(`${ID}/objects/SHA`) as [string];
  const right = w.s3.current(BUCKET, key)?.data as Uint8Array;
  w.s3.putObject(BUCKET, key, new Uint8Array(right.length));
  expect((await w.move(ID)).body.state).toBe("more");
  await w.queue.drain(w.bindings(), { atOnce: 4 });
  const running = w.queue.run(() => w.bindings(), 2);
  const stopped = await migrate();
  expect(stopped.exit).toBe(1);
  expect(stopped.output).toContain("this does not pass by itself");
  expect(stopped.output).toContain(key);
  w.s3.putObject(BUCKET, key, right);
  const { output, exit } = await migrate();
  await running.stop();
  expect(exit, output).toBe(0);
  expect(w.where(ID).storage_location).toBe("prepublish");
});

test("--rollback waits for the lanes to end, and then takes the move back", async () => {
  await migrate();
  w.later(ID, 3);
  w.limits = { ...w.limits, inFlight: 1, lanes: { ...w.limits.lanes, beatMs: 5 } };
  expect((await w.move(ID)).body.state).toBe("more");
  w.s3.holdNext("CopyObject", 60_000);
  const running = w.queue.run(() => w.bindings(), 2);
  while (w.s3.holding() === 0) await Bun.sleep(1);
  const rollback = migrate("--rollback");
  while (!w.run(ID)?.called_off_at) await Bun.sleep(1);
  await Bun.sleep(200);
  // Not before the copy that is under way has ended.
  expect(w.where(ID).storage_location).toBe("migrating");
  w.s3.releaseHolds();
  const { output, exit } = await rollback;
  await running.stop();
  expect(exit, output).toBe(0);
  expect(output).toContain("Taken back");
  expect(w.where(ID)).toEqual({ storage_location: "public", visibility: "private" });
  const now = copied();
  await w.queue.drain(w.bindings());
  expect(copied()).toBe(now);
  expect(now).toBeLessThan(FILES);
  expect(w.run(ID)).toBeNull();
});
