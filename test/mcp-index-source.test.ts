/**
 * `publicIndexSource` against a real local HTTP server that answers each request when the test
 * says: overlapping reads of one dataset share one request (single flight), a failure reaches every
 * waiter, and a read held while its dataset is evicted still leaves its own answer kept.
 *
 * CI TIER: process. It serves a loopback `Bun.serve`; offline.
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

const FAILING = (): Response => new Response("down", { status: 503 });

describe("publicIndexSource keeps one request per dataset in flight", () => {
  test("two overlapping reads send one request and both get its result", async () => {
    const origin = scriptedServer();
    stops.push(origin.stop);
    const told: IndexVersion[] = [];
    const source = publicIndexSource({ zarrBase: origin.url, onIndex: (_id, v) => told.push(v) });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    origin.plan.push(async () => {
      await gate;
      return ok("U1", '"v1"');
    });

    const first = source.read(ID);
    await until(() => origin.seen.length === 1);
    const second = source.read(ID);
    await Bun.sleep(100);
    expect(origin.seen.length).toBe(1);

    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe("ok");
    expect(b).toBe(a);
    expect(origin.seen.length).toBe(1);
    expect(told.map((v) => v.convertedAt)).toEqual(["U1"]);
  });

  test("a failed flight fails both waiters, and the next read sends a new request", async () => {
    const origin = scriptedServer();
    stops.push(origin.stop);
    const source = publicIndexSource({ zarrBase: origin.url });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    origin.plan.push(async () => {
      await gate;
      return FAILING();
    });

    const first = source.read(ID);
    await until(() => origin.seen.length === 1);
    const second = source.read(ID);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe("invalid");
    expect(b).toBe(a);
    expect(origin.seen.length).toBe(1);

    origin.plan.push(() => ok("U1", '"v1"'));
    expect((await source.read(ID)).status).toBe("ok");
    expect(origin.seen.length).toBe(2);
  });

  test("a read after the flight settled sends a new conditional request", async () => {
    const origin = scriptedServer();
    stops.push(origin.stop);
    const source = publicIndexSource({ zarrBase: origin.url });
    origin.plan.push(() => ok("U1", '"v1"'));
    const first = await source.read(ID);
    origin.plan.push(() => new Response(null, { status: 304 }));
    const second = await source.read(ID);
    expect(origin.seen.length).toBe(2);
    expect(origin.seen[0]?.ifNoneMatch).toBeNull();
    expect(origin.seen[1]?.ifNoneMatch).toBe('"v1"');
    expect(second).toBe(first);
  });

  test("a read held while its dataset is evicted still leaves the newest answer kept", async () => {
    const origin = scriptedServer();
    stops.push(origin.stop);
    const told = new Map<string, string | null>();
    const source = publicIndexSource({
      zarrBase: origin.url,
      onIndex: (id, v) => told.set(id, v.convertedAt),
    });
    origin.plan.push(() => ok("A1", '"a1"'));
    await source.read(ID);

    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    origin.plan.push(async () => {
      await gate;
      return ok("A2", '"a2"');
    });
    const held = source.read(ID); // conditional on "a1", answered 200 "a2" once released
    await until(() => origin.seen.length === 2);

    // Four other datasets push A out of the kept copies while its read is held.
    for (const other of ["nm099501", "nm099502", "nm099503", "nm099504"]) {
      origin.plan.push(() => ok(`${other}-U`, `"${other}"`));
      await source.read(other);
    }
    release();
    expect((await held).status).toBe("ok");
    expect(told.get(ID)).toBe("A2");

    // The kept copy is the held read's answer: the next request carries its tag.
    origin.plan.push(() => new Response(null, { status: 304 }));
    await source.read(ID);
    expect(origin.seen.at(-1)?.ifNoneMatch).toBe('"a2"');
    expect(told.get(ID)).toBe("A2");
  });
});

describe("the too-large hint", () => {
  const huge = () =>
    new Response("{}", { headers: { "content-length": String(64 * 1024 * 1024) } });

  async function detailFrom(zarrBase: string): Promise<string> {
    // The size is read from the header, so a transport that answers is all this needs: a
    // server on this machine cannot stand at a built-in https address.
    const transport = Object.assign(async () => huge(), { preconnect: fetch.preconnect });
    const read = await publicIndexSource({ zarrBase, fetch: transport as typeof fetch }).read(ID);
    if (read.status !== "too_large") throw new Error(read.status);
    return read.detail;
  }

  test("keeps the public link on the default base", async () => {
    expect(await detailFrom("https://zarr.nemar.org")).toContain(
      `It is public at https://zarr.nemar.org/${ID}/zarr/index.json -- read it directly.`,
    );
  });

  test("names the setting instead of a custom base", async () => {
    const detail = await detailFrom("https://mirror.example/secret");
    expect(detail).toContain("It is public at the NEMAR_ZARR_BASE address");
    expect(detail).not.toContain("mirror.example");
    expect(detail).not.toContain("secret");
  });

  test("a built-in host with a path of one's own is a custom base", async () => {
    const detail = await detailFrom("https://zarr.nemar.org/SECRET-PATH");
    expect(detail).toContain("It is public at the NEMAR_ZARR_BASE address");
    expect(detail).not.toContain("SECRET-PATH");
  });
});
