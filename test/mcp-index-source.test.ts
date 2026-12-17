/**
 * `publicIndexSource` against a real local HTTP server that answers each request when the test
 * says: overlapping reads of one dataset get their answers out of order, and the kept copy and the
 * version told to `onIndex` must follow the newest read, never an older answer arriving late.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type IndexVersion, publicIndexSource } from "../src/lib/mcp/index-source";

const FIXTURE = join(import.meta.dir, "..", "backend", "test", "fixtures", "mcp");
const ID = "nm099500";
const BASE_DOC = JSON.parse(
  readFileSync(join(FIXTURE, "nm099500-index-v3.json"), "utf8"),
) as Record<string, unknown>;

const docOf = (updated: string): string =>
  JSON.stringify({
    ...BASE_DOC,
    updated_utc: updated,
    data_base: `https://fixture.nemar.test/${ID}/zarr/`,
    contract_base: `https://fixture.nemar.test/${ID}/zarr/`,
  });

type Answer = (req: Request) => Response | Promise<Response>;

function scriptedServer() {
  const plan: Answer[] = [];
  const seen: Array<{ ifNoneMatch: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push({ ifNoneMatch: req.headers.get("if-none-match") });
      const next = plan.shift();
      return next ? next(req) : new Response("nothing planned", { status: 500 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, plan, seen, stop: () => server.stop(true) };
}

const ok = (updated: string, etag: string): Response =>
  new Response(docOf(updated), { status: 200, headers: { etag } });

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

describe("publicIndexSource with overlapping reads", () => {
  test("a late 304 does not re-keep a copy a newer read replaced", async () => {
    const origin = scriptedServer();
    stops.push(origin.stop);
    const told: IndexVersion[] = [];
    const source = publicIndexSource({ zarrBase: origin.url, onIndex: (_id, v) => told.push(v) });

    origin.plan.push(() => ok("U1", '"v1"'));
    await source.read(ID);

    let release304: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release304 = r;
    });
    origin.plan.push(async () => {
      await gate;
      return new Response(null, { status: 304 });
    });
    origin.plan.push(() => ok("U2", '"v2"'));

    const slow = source.read(ID); // started first, answers 304 late
    await until(() => origin.seen.length === 2);
    await source.read(ID); // started second, answers 200 with the new version
    expect(told.at(-1)?.convertedAt).toBe("U2");

    release304();
    const late = await slow;
    expect(late.status).toBe("ok");
    // The late 304 confirmed the old copy; it must not become the current identity again.
    expect(told.at(-1)?.convertedAt).toBe("U2");

    origin.plan.push(() => new Response(null, { status: 304 }));
    await source.read(ID);
    expect(origin.seen.at(-1)?.ifNoneMatch).toBe('"v2"');
    expect(told.at(-1)?.convertedAt).toBe("U2");
  });

  test("an earlier-started 200 arriving late does not overwrite a newer copy", async () => {
    const origin = scriptedServer();
    stops.push(origin.stop);
    const told: IndexVersion[] = [];
    const source = publicIndexSource({ zarrBase: origin.url, onIndex: (_id, v) => told.push(v) });

    let releaseOld: () => void = () => {};
    const gate = new Promise<void>((r) => {
      releaseOld = r;
    });
    origin.plan.push(async () => {
      await gate;
      return ok("OLD", '"old"');
    });
    origin.plan.push(() => ok("NEW", '"new"'));

    const first = source.read(ID);
    await until(() => origin.seen.length === 1);
    await source.read(ID);
    expect(told.map((v) => v.convertedAt)).toEqual(["NEW"]);

    releaseOld();
    expect((await first).status).toBe("ok");
    expect(told.map((v) => v.convertedAt)).toEqual(["NEW"]);

    origin.plan.push(() => new Response(null, { status: 304 }));
    await source.read(ID);
    expect(origin.seen.at(-1)?.ifNoneMatch).toBe('"new"');
  });
});
