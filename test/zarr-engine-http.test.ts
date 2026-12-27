/**
 * The engine's HTTP layer (`src/lib/zarr-engine/http.ts`) against a real `Bun.serve`
 * stand-in on 127.0.0.1: the host policy, the promise that no credential ever leaves
 * the process, the range cache (hits, eviction, what is never cached) and the source
 * kind in every cache key. No mocks: every request below is a real HTTP request, and the
 * stand-in records the headers it actually received.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { publicUrlOr } from "../src/lib/public-url.js";
import {
  EngineConfigError,
  MemoryJsonCache,
  RangeCache,
  checkHost,
  createPublicFetcher,
  fetchJsonDocument,
  isHttpsDowngrade,
  readBodyCapped,
  resolveBases,
  storeIdentity,
  withBodyCaps,
  withRangeCache,
  zarrBaseForApi,
  zarrBaseSource,
} from "../src/lib/zarr-engine/http.js";

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
}

const OBJECT = new Uint8Array(1000).map((_, i) => i % 251);
let seen: Seen[] = [];
let mode: "good" | "short206" | "bare200" | "5xx" = "good";
let server: ReturnType<typeof Bun.serve>;
/** Bytes a long-stream route has produced, whether its client hung up, and whether it ran to
 *  its end (which a bounded client never lets it reach). */
let streamed = 0;
let streamCancelled = false;
let streamEnded = false;
const CHUNK = new Uint8Array(64 * 1024).fill(0x20);
/** Far past every cap below, so only a client that reads without a bound sees the end. */
const LIMIT = 64 * 1024 * 1024;
/** A long body: 64 KiB of spaces per pull until the client cancels or {@link LIMIT} is reached. */
function endlessBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (streamed >= LIMIT) {
        streamEnded = true;
        controller.close();
        return;
      }
      streamed += CHUNK.length;
      controller.enqueue(CHUNK);
      await Bun.sleep(0);
    },
    cancel() {
      streamCancelled = true;
    },
  });
}
/** Wait, at most 5 s, for the client to cancel the stream. A test that waits sets its own
 *  timeout above that, so a client that never cancels fails the assertion, not the timeout. */
const CANCEL_TEST_TIMEOUT_MS = 10_000;
async function untilCancelled(): Promise<void> {
  for (let i = 0; i < 200 && !streamCancelled; i++) await Bun.sleep(25);
}
const base = () => `http://127.0.0.1:${server.port}`;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      seen.push({
        method: req.method,
        path: url.pathname,
        headers: Object.fromEntries(req.headers.entries()),
      });
      if (url.pathname === "/redirect-local") {
        return new Response(null, { status: 302, headers: { location: "/object" } });
      }
      if (url.pathname === "/redirect-away") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://example.invalid/object" },
        });
      }
      if (url.pathname === "/redirect-down") {
        // What an https origin does when it sends the client to a plain-http address.
        return new Response(null, { status: 302, headers: { location: `${base()}/object` } });
      }
      if (url.pathname === "/loop") {
        return new Response(null, { status: 302, headers: { location: "/loop" } });
      }
      if (url.pathname === "/endless.json") return new Response(endlessBody());
      if (url.pathname === "/endless-206") {
        return new Response(endlessBody(), { status: 206 });
      }
      if (url.pathname === "/whole-200") return new Response(OBJECT, { status: 200 });
      if (url.pathname === "/endless-200") return new Response(endlessBody(), { status: 200 });
      if (url.pathname === "/long-206") {
        // A 206 that honestly says it carries 20 bytes when 10 were asked for.
        return new Response(OBJECT.slice(0, 20), { status: 206 });
      }
      if (url.pathname === "/utf8.json") return Response.json({ s: "é".repeat(10) });
      if (url.pathname === "/doc.json") return Response.json({ a: 1 });
      if (url.pathname === "/bad.json") return new Response("{nope");
      if (url.pathname === "/object") {
        const range = req.headers.get("range");
        const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
        if (!m) return new Response(OBJECT, { status: 200 });
        if (mode === "5xx") return new Response("boom", { status: 503 });
        if (mode === "bare200") return new Response(OBJECT, { status: 200 });
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = OBJECT.slice(start, mode === "short206" ? end : end + 1);
        return new Response(slice, { status: 206 });
      }
      return new Response(null, { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  streamed = 0;
  streamCancelled = false;
  streamEnded = false;
  seen = [];
  mode = "good";
});

const rangeInit = (range: string) => ({ headers: { Range: range } });

describe("what a message may show of a URL", () => {
  // Every base setting the code derives, written out so that a change to the list is seen here.
  test.each([
    "https://zarr.nemar.org",
    "https://zarr-test.nemar.org",
    "https://api.nemar.org",
    "https://api-test.nemar.org",
    "https://nemar-api-dev.sccn-org.workers.dev",
    "https://nemar-api.sccn-org.workers.dev",
    "https://nemar-api.sccn-org.workers.dev/data",
    "https://api.nemar.org/data",
    "https://api-test.nemar.org/data",
    "https://nemar-api-dev.sccn-org.workers.dev/data",
  ])("a built-in base keeps the address built under it: %s", (base) => {
    const url = `${base}/nm000104/zarr/index.json`;
    expect(publicUrlOr(url, base, "SETTING")).toBe(url);
    expect(publicUrlOr(url, `${base}/`, "SETTING")).toBe(url);
    expect(publicUrlOr(base, base, "SETTING")).toBe(base);
  });

  test.each([
    "https://zarr.nemar.org/SECRET-PATH",
    "https://api.nemar.org/data/SECRET-PATH",
    "https://nemar-api.sccn-org.workers.dev/SECRET-PATH",
    "https://api.nemar.org/DATA",
    "https://api.nemar.org//data",
    "https://api.nemar.org/data/..",
    "https://ZARR.NEMAR.ORG",
    "HTTPS://zarr.nemar.org",
    "https://zarr.nemar.org:443",
    "https://zarr.nemar.org:8443",
    "https:\\\\zarr.nemar.org",
    " https://zarr.nemar.org",
    "https://zarr.nemar.org ",
    "https://zarr.nemar.org.evil.test",
    "https://evilzarr.nemar.org",
    "https://user:secret@zarr.nemar.org",
    "https://@zarr.nemar.org",
    "https://name:123/45@host/api",
    "http://zarr.nemar.org",
    "http://127.0.0.1:9/data",
    "https://zarr.nemar.org?token=secret",
    "https://zarr.nemar.org#secret",
    "https://zarr.nemar.org?",
    "https://mirror.example/secret",
    "user:secret@zarr.nemar.org",
    "not a url secret",
    "",
  ])("any other base gives the label and nothing from the address: %j", (base) => {
    const url = `${base}/nm000104/zarr/index.json`;
    expect(publicUrlOr(url, base, "SETTING")).toBe("SETTING");
    expect(publicUrlOr(url, base)).toBe("a custom address");
  });

  test("an address not under its base, or with no base, gives the label", () => {
    const base = "https://zarr.nemar.org";
    for (const url of [
      "https://zarr.nemar.org.evil.test/x",
      "https://elsewhere.example/secret",
      "https://zarr.nemar.orgsecret",
    ]) {
      expect(publicUrlOr(url, base, "SETTING")).toBe("SETTING");
    }
    expect(publicUrlOr(base, undefined, "SETTING")).toBe("SETTING");
  });

  const CUSTOM = "https://mirror.example/secret/index.json";
  test.each([
    ["a network error", () => Promise.reject(new Error("boom"))],
    ["a bad status", async () => new Response("no", { status: 500 })],
    ["a body over the cap", async () => new Response("x".repeat(100))],
    ["a body that is not JSON", async () => new Response("{")],
    [
      "a body that fails part way",
      async () => new Response(new ReadableStream({ start: (c) => c.error(new Error("broke")) })),
    ],
  ])("a JSON document's error detail does not name a custom URL: %s", async (_name, answer) => {
    const r = await fetchJsonDocument(answer, CUSTOM, 10);
    if (r.status !== "error") throw new Error(r.status);
    expect(r.detail).toContain("a custom address");
    expect(r.detail).not.toContain("secret");
  });

  test("a redirect loop on a custom URL does not name it", async () => {
    const loop = createPublicFetcher(
      async () => new Response(null, { status: 302, headers: { location: "/secret" } }),
    );
    await expect(loop(CUSTOM, {})).rejects.toThrow(
      /^too many redirects fetching a custom address$/,
    );
  });

  const looping = async () => new Response(null, { status: 302, headers: { location: "/again" } });

  test("a redirect loop names the setting it was read under, or keeps a built-in address", async () => {
    const custom = "https://zarr.nemar.org/SECRET-PATH";
    const fetcher = createPublicFetcher(looping, [
      { base: "https://zarr.nemar.org", label: "BUILT_IN" },
      { base: custom, label: "NEMAR_ZARR_BASE" },
    ]);
    // Under both: the longer base is the setting it came from.
    await expect(fetcher(`${custom}/x`, {})).rejects.toThrow(
      /^too many redirects fetching NEMAR_ZARR_BASE$/,
    );
    await expect(fetcher("https://zarr.nemar.org/x", {})).rejects.toThrow(
      /^too many redirects fetching https:\/\/zarr\.nemar\.org\/x$/,
    );
  });

  const downgradeTo = (location: string) => async () =>
    new Response(null, { status: 302, headers: { location } });

  test.each([
    [
      "the same custom base over http",
      "https://127.0.0.1:1/SECRETPATH",
      "http://127.0.0.1:1/SECRETPATH/x",
      "NEMAR_ZARR_BASE",
    ],
    [
      "a custom base written another way",
      "https://MIRROR.invalid:443/SECRETPATH",
      "http://mirror.invalid/SECRETPATH/x",
      "NEMAR_ZARR_BASE",
    ],
    [
      "a target outside the base",
      "https://127.0.0.1:1/SECRETPATH",
      "http://other.invalid/y",
      "http://other.invalid/y",
    ],
  ])("a refused downgrade does not print the base: %s", async (_name, base, location, shown) => {
    const fetcher = createPublicFetcher(downgradeTo(location), [
      { base, label: "NEMAR_ZARR_BASE" },
    ]);
    const err = await fetcher(`${base}/nm000104`, {}).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(`refused redirect from NEMAR_ZARR_BASE to ${shown}: https to http`);
  });

  test("a refused downgrade under a built-in base prints both addresses", async () => {
    const from = "https://zarr.nemar.org/nm000104";
    const to = "http://zarr.nemar.org/nm000104";
    const fetcher = createPublicFetcher(downgradeTo(to), [
      { base: "https://zarr.nemar.org", label: "NEMAR_ZARR_BASE" },
    ]);
    await expect(fetcher(from, {})).rejects.toThrow(
      `refused redirect from ${from} to ${to}: https to http`,
    );
  });

  test("a JSON document's error keeps the address under a built-in base", async () => {
    const url = "https://zarr.nemar.org/nm000104/zarr/index.json";
    const r = await fetchJsonDocument(async () => new Response("{"), url, 10, {
      base: "https://zarr.nemar.org",
      label: "NEMAR_ZARR_BASE",
    });
    expect(r.status === "error" ? r.detail : "").toStartWith(`${url} did not parse`);
  });
});

describe("host policy", () => {
  test.each([
    ["https://zarr.nemar.org", true],
    ["https://example.com:8443/x", true],
    ["http://127.0.0.1:1234", true],
    ["http://localhost:1234/x", false],
    ["http://[::1]:1234", true],
    ["http://zarr.nemar.org", false],
    ["http://example.com", false],
    ["http://127.0.0.1.evil.com", false],
    ["http://localhost.evil.com", false],
    ["ftp://127.0.0.1", false],
    ["file:///etc/passwd", false],
    ["https://user:pw@zarr.nemar.org", false],
    ["http://user@127.0.0.1", false],
    ["not a url", false],
  ])("%s -> %p", (value, ok) => {
    expect(checkHost(value).ok).toBe(ok);
  });

  const NOT_A_URL = "the value is not a valid URL";
  const CREDENTIALS = "the URL carries a user name or password";
  const NOT_ALLOWED = "only https, or http to 127.0.0.1 or [::1], is allowed";

  // Each reason is compared whole: nothing of a refused value may be in it.
  test.each([
    ["http://user:secret@[bad", NOT_A_URL],
    ["//user:secret@[bad", NOT_A_URL],
    ["user:secret@host.example/api", NOT_ALLOWED],
    ["foo://user:secret@host.example/api", CREDENTIALS],
    ["http://user:secret@host.example/api", CREDENTIALS],
    ["https://user:secret@host.example/api", CREDENTIALS],
    ["ftp://user:secret@host.example/x", CREDENTIALS],
    // An unescaped `/` in a password: host `name`, port 123, and the rest is the path.
    ["http://name:123/45@host/api", NOT_ALLOWED],
    ["http://secret.example/secret?key=secret#secret", NOT_ALLOWED],
  ])("the refusal of %s says nothing from it", async (value, reason) => {
    expect(checkHost(value)).toEqual({ ok: false, reason });
    // The fetcher's own message embeds the reason and must add nothing from the URL.
    const err = await createPublicFetcher()(value, {}).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(`refused: ${reason}`);
  });

  test("the bases default to production and refuse a non-loopback http base", () => {
    // Named, because the nightly run points the default API at staging.
    expect(resolveBases({}, "https://api.nemar.org").zarrBase).toBe("https://zarr.nemar.org");
    expect(
      resolveBases({
        NEMAR_ZARR_BASE: "http://127.0.0.1:9/",
        NEMAR_ZARR_DATA_PLANE: "http://[::1]:9/data/",
      }),
    ).toEqual({
      zarrBase: "http://127.0.0.1:9",
      dataPlaneBase: "http://[::1]:9/data",
    });
    expect(() => resolveBases({ NEMAR_ZARR_BASE: "http://zarr.nemar.org" })).toThrow(
      EngineConfigError,
    );
    expect(() => resolveBases({ NEMAR_ZARR_DATA_PLANE: "http://example.com/data" })).toThrow(
      EngineConfigError,
    );
  });

  test("the zarr base follows the account's API host", () => {
    expect(resolveBases({}, "https://api.nemar.org")).toEqual({
      zarrBase: "https://zarr.nemar.org",
      dataPlaneBase: "https://api.nemar.org/data",
    });
    expect(resolveBases({}, "https://api-test.nemar.org/")).toEqual({
      zarrBase: "https://zarr-test.nemar.org",
      dataPlaneBase: "https://api-test.nemar.org/data",
    });
    // The staging Worker's own name is staging too: CI aims at it, and production Zarr is
    // unreachable there (the CI deny step).
    expect(resolveBases({}, "https://nemar-api-dev.sccn-org.workers.dev")).toEqual({
      zarrBase: "https://zarr-test.nemar.org",
      dataPlaneBase: "https://nemar-api-dev.sccn-org.workers.dev/data",
    });
  });

  test("any other API host falls back to the production zarr base", () => {
    for (const api of [
      "https://api.example.org",
      "http://127.0.0.1:8787",
      "https://zarr-test.nemar.org.evil.example",
      "not a url",
    ]) {
      expect(zarrBaseForApi(api)).toEqual({ base: "https://zarr.nemar.org", source: "default" });
    }
    expect(resolveBases({}, "http://127.0.0.1:8787")).toEqual({
      zarrBase: "https://zarr.nemar.org",
      dataPlaneBase: "http://127.0.0.1:8787/data",
    });
  });

  test("NEMAR_ZARR_BASE and NEMAR_ZARR_DATA_PLANE override the account, and the host rule still applies", () => {
    expect(
      resolveBases(
        { NEMAR_ZARR_BASE: "http://127.0.0.1:9", NEMAR_ZARR_DATA_PLANE: "http://127.0.0.1:9/data" },
        "https://api-test.nemar.org",
      ),
    ).toEqual({ zarrBase: "http://127.0.0.1:9", dataPlaneBase: "http://127.0.0.1:9/data" });
    expect(() =>
      resolveBases({ NEMAR_ZARR_BASE: "http://localhost:9" }, "https://api-test.nemar.org"),
    ).toThrow(EngineConfigError);
  });

  test("zarrBaseSource says where the base came from", () => {
    expect(zarrBaseSource({ NEMAR_ZARR_BASE: "http://127.0.0.1:9" }, "https://api.nemar.org")).toBe(
      "env",
    );
    expect(zarrBaseSource({}, "https://api-test.nemar.org")).toBe("account");
    expect(zarrBaseSource({}, "https://api.example.org")).toBe("default");
  });

  test("the fetcher refuses a non-loopback http URL without sending anything", async () => {
    const f = createPublicFetcher();
    await expect(f("http://example.invalid/object")).rejects.toThrow("refused");
  });

  test("a redirect to a host the policy refuses is not followed", async () => {
    const f = createPublicFetcher();
    await expect(f(`${base()}/redirect-away`)).rejects.toThrow("refused");
    expect(seen.map((s) => s.path)).toEqual(["/redirect-away"]);
  });

  test("a redirect to an allowed host is followed, and a loop ends", async () => {
    const f = createPublicFetcher();
    const r = await f(`${base()}/redirect-local`);
    expect(r.status).toBe(200);
    await expect(f(`${base()}/loop`)).rejects.toThrow("too many redirects");
  });
});

describe("no https to http redirect", () => {
  // An https origin cannot be stood up here without a certificate, so the https hop goes through
  // the fetcher's injectable transport: a request for https://zarr.test/... is carried, over a
  // real connection, to the stand-in, which answers with the redirect an https host would send.
  const carried = (url: string, init: RequestInit) =>
    fetch(url.replace("https://zarr.test", base()), init);

  test("a redirect from https to plain http on loopback is refused, and the target is not requested", async () => {
    const f = createPublicFetcher(carried);
    await expect(f("https://zarr.test/redirect-down")).rejects.toThrow("https to http");
    expect(seen.map((s) => s.path)).toEqual(["/redirect-down"]);
  });

  test("http to http on loopback and https to https still follow", async () => {
    const plain = await createPublicFetcher()(`${base()}/redirect-local`);
    expect(plain.status).toBe(200);
    const secure = await createPublicFetcher(carried)("https://zarr.test/redirect-local");
    // The carried request's redirect is relative, so it stays https://zarr.test.
    expect(secure.status).toBe(200);
  });

  test("isHttpsDowngrade is true only for https -> http", () => {
    expect(isHttpsDowngrade("https://a.test/x", "http://127.0.0.1/y")).toBe(true);
    expect(isHttpsDowngrade("http://127.0.0.1/x", "http://127.0.0.1/y")).toBe(false);
    expect(isHttpsDowngrade("https://a.test/x", "https://b.test/y")).toBe(false);
    expect(isHttpsDowngrade("http://127.0.0.1/x", "https://b.test/y")).toBe(false);
  });
});

describe("no credentials, by construction", () => {
  test("Proxy-Authorization is refused, and so is a credential header in a Headers instance", async () => {
    const f = createPublicFetcher();
    await expect(
      f(`${base()}/object`, { headers: { "Proxy-Authorization": "Basic x" } }),
    ).rejects.toThrow(/proxy-authorization/i);
    const h = new Headers({ Authorization: "Bearer k" });
    // The Fetcher type wants a record; a caller that passes a Headers instance anyway is inspected.
    await expect(
      f(`${base()}/object`, { headers: h as unknown as Record<string, string> }),
    ).rejects.toThrow("refuses");
    expect(seen).toEqual([]);
  });

  test("the stand-in never receives Authorization or Cookie, on any request", async () => {
    const f = createPublicFetcher();
    await f(`${base()}/object`, rangeInit("bytes=0-9"));
    await f(`${base()}/doc.json`);
    await f(`${base()}/redirect-local`);
    expect(seen.length).toBeGreaterThan(2);
    for (const s of seen) {
      expect(Object.keys(s.headers)).not.toContain("authorization");
      expect(Object.keys(s.headers)).not.toContain("cookie");
    }
  });

  test.each(["Authorization", "authorization", "Cookie", "Proxy-Authorization"])(
    "a request carrying %s is refused before it is sent",
    async (name) => {
      const f = createPublicFetcher();
      await expect(f(`${base()}/object`, { headers: { [name]: "secret" } })).rejects.toThrow(
        "refuses",
      );
      expect(seen).toEqual([]);
    },
  );

  test("a URL with a user name or password is refused before it is sent", async () => {
    const f = createPublicFetcher();
    await expect(f(`http://user:pw@127.0.0.1:${server.port}/object`)).rejects.toThrow("refused");
    expect(seen).toEqual([]);
  });

  test("the refusal holds through the range cache wrapper too", async () => {
    const f = withRangeCache(createPublicFetcher(), new RangeCache("public"));
    await expect(
      f(`${base()}/object`, { headers: { Range: "bytes=0-9", Authorization: "x" } }),
    ).rejects.toThrow("refuses");
    expect(seen).toEqual([]);
  });
});

describe("range cache", () => {
  test("a repeated Range is served from memory with no second request", async () => {
    const cache = new RangeCache("public");
    const f = withRangeCache(createPublicFetcher(), cache);
    const first = await f(`${base()}/object`, rangeInit("bytes=10-19"));
    expect(first.status).toBe(206);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(OBJECT.slice(10, 20));
    const second = await f(`${base()}/object`, rangeInit("bytes=10-19"));
    expect(second.status).toBe(206);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(OBJECT.slice(10, 20));
    expect(seen.length).toBe(1);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, entries: 1, bytes: 10 });
  });

  test("different ranges and different URLs are different entries", async () => {
    const f = withRangeCache(createPublicFetcher(), new RangeCache("public"));
    await f(`${base()}/object`, rangeInit("bytes=0-9"));
    await f(`${base()}/object`, rangeInit("bytes=0-10"));
    await f(`${base()}/object?other=1`, rangeInit("bytes=0-9"));
    expect(seen.length).toBe(3);
  });

  test("the same URL and Range under two store identities are two entries", async () => {
    const cache = new RangeCache("public");
    const oldStore = withRangeCache(createPublicFetcher(), cache, "store-a");
    const newStore = withRangeCache(createPublicFetcher(), cache, "store-b");
    await oldStore(`${base()}/object`, rangeInit("bytes=0-9"));
    await oldStore(`${base()}/object`, rangeInit("bytes=0-9"));
    expect(seen.length).toBe(1);
    // A re-converted store keeps its chunk URLs: only the identity tells the bytes apart.
    await newStore(`${base()}/object`, rangeInit("bytes=0-9"));
    expect(seen.length).toBe(2);
    expect(cache.stats().entries).toBe(2);
  });

  test("the least recently used entry is evicted when the byte bound is passed", async () => {
    const cache = new RangeCache("public", 25);
    const f = withRangeCache(createPublicFetcher(), cache);
    const get = (r: string) => f(`${base()}/object`, rangeInit(r)).then((x) => x.arrayBuffer());
    await get("bytes=0-9"); // A
    await get("bytes=10-19"); // B   (20 bytes)
    await get("bytes=0-9"); // touch A: B is now the oldest
    await get("bytes=20-29"); // C: 30 > 25, evicts B
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 20 });
    seen = [];
    await get("bytes=0-9"); // A still cached
    await get("bytes=20-29"); // C still cached
    expect(seen.length).toBe(0);
    await get("bytes=10-19"); // B was evicted: a real request
    expect(seen.length).toBe(1);
  });

  test("an entry larger than the whole bound is not stored", async () => {
    const cache = new RangeCache("public", 5);
    const f = withRangeCache(createPublicFetcher(), cache);
    await f(`${base()}/object`, rangeInit("bytes=0-9"));
    await f(`${base()}/object`, rangeInit("bytes=0-9"));
    expect(seen.length).toBe(2);
    expect(cache.stats().entries).toBe(0);
  });

  test("a bare 200 is never cached", async () => {
    mode = "bare200";
    const cache = new RangeCache("public");
    const f = withRangeCache(createPublicFetcher(), cache);
    expect((await f(`${base()}/object`, rangeInit("bytes=0-9"))).status).toBe(200);
    expect((await f(`${base()}/object`, rangeInit("bytes=0-9"))).status).toBe(200);
    expect(seen.length).toBe(2);
    expect(cache.stats().entries).toBe(0);
  });

  test("a 5xx is never cached", async () => {
    mode = "5xx";
    const cache = new RangeCache("public");
    const f = withRangeCache(createPublicFetcher(), cache);
    expect((await f(`${base()}/object`, rangeInit("bytes=0-9"))).status).toBe(503);
    mode = "good";
    expect((await f(`${base()}/object`, rangeInit("bytes=0-9"))).status).toBe(206);
    expect(cache.stats().entries).toBe(1);
  });

  test("a short 206 is passed on but never cached", async () => {
    mode = "short206";
    const cache = new RangeCache("public");
    const f = withRangeCache(createPublicFetcher(), cache);
    const r = await f(`${base()}/object`, rangeInit("bytes=0-9"));
    expect(new Uint8Array(await r.arrayBuffer()).length).toBe(9);
    expect(cache.stats().entries).toBe(0);
  });

  test("a request without Range bypasses the cache", async () => {
    const cache = new RangeCache("public");
    const f = withRangeCache(createPublicFetcher(), cache);
    await f(`${base()}/doc.json`);
    await f(`${base()}/doc.json`);
    expect(seen.length).toBe(2);
    expect(cache.stats()).toMatchObject({ entries: 0, hits: 0, misses: 0 });
  });
});

describe("the source kind is in every cache key", () => {
  test("storeIdentity changes with each of kind-origin, dataset, commit and timestamp", () => {
    const store = {
      dataBase: "https://data.example/nm000001/zarr/",
      datasetId: "nm000001",
      sourceCommit: "a".repeat(40),
      convertedAt: "2026-01-01T00:00:00Z",
    };
    const id = storeIdentity("public", store);
    expect(storeIdentity("public", { ...store })).toBe(id);
    // The path under the origin is not identity, the origin is.
    expect(storeIdentity("public", { ...store, dataBase: "https://data.example/other/" })).toBe(id);
    for (const changed of [
      { dataBase: "https://other.example/nm000001/zarr/" },
      { datasetId: "nm000002" },
      { sourceCommit: "b".repeat(40) },
      { convertedAt: "2026-01-02T00:00:00Z" },
      { convertedAt: null },
    ]) {
      expect(storeIdentity("public", { ...store, ...changed })).not.toBe(id);
    }
  });

  test("range cache keys start with the kind", () => {
    const cache = new RangeCache("public");
    expect(cache.key("u", "bytes=0-1").startsWith("public\n")).toBe(true);
    // Another kind (a future private source) would write a different key for the same URL and Range.
    const other = new RangeCache("public");
    Object.defineProperty(other, "kind", { value: "private" });
    expect(other.key("u", "bytes=0-1")).not.toBe(cache.key("u", "bytes=0-1"));
  });

  test("json cache keys start with the kind, and the footer-shaped key round-trips", async () => {
    const cache = new MemoryJsonCache("public");
    const key = {
      datasetId: "nm099500",
      sourceCommit: "c".repeat(40),
      convertedAt: null,
      projection: "p",
    };
    expect(cache.key(key).startsWith("public\n")).toBe(true);
    expect(await cache.get(key)).toBeUndefined();
    cache.put(key, [1, 2]);
    expect(await cache.get(key)).toEqual([1, 2]);
    const other = new MemoryJsonCache("public");
    Object.defineProperty(other, "kind", { value: "private" });
    expect(other.key(key)).not.toBe(cache.key(key));
  });

  test("the json cache drops its oldest entry past the bound", async () => {
    const cache = new MemoryJsonCache("public", 2);
    const k = (n: number) => ({
      datasetId: "nm099500",
      sourceCommit: "",
      convertedAt: null,
      projection: String(n),
    });
    cache.put(k(1), 1);
    cache.put(k(2), 2);
    cache.put(k(3), 3);
    expect(cache.size).toBe(2);
    expect(await cache.get(k(1))).toBeUndefined();
    expect(await cache.get(k(3))).toBe(3);
  });
});

describe("fetchJsonDocument", () => {
  const f = createPublicFetcher();
  test("ok, not_found, error", async () => {
    expect(await fetchJsonDocument(f, `${base()}/doc.json`, 1000)).toEqual({
      status: "ok",
      doc: { a: 1 },
    });
    expect(await fetchJsonDocument(f, `${base()}/missing.json`, 1000)).toEqual({
      status: "not_found",
    });
    expect(await fetchJsonDocument(f, `${base()}/bad.json`, 1000)).toMatchObject({
      status: "error",
    });
    expect(await fetchJsonDocument(f, `${base()}/doc.json`, 3)).toMatchObject({ status: "error" });
    expect(await fetchJsonDocument(f, "http://example.invalid/x", 1000)).toMatchObject({
      status: "error",
    });
  });
});

describe("bounded bodies", () => {
  test(
    "a JSON body without Content-Length is cut off past the cap, not read whole",
    async () => {
      const r = await fetchJsonDocument(createPublicFetcher(), `${base()}/endless.json`, 1_000_000);
      expect(r).toMatchObject({ status: "error" });
      expect((r as { detail: string }).detail).toContain("larger than 1000000 bytes");
      await untilCancelled();
      expect(streamCancelled).toBe(true);
      expect(streamEnded).toBe(false);
    },
    CANCEL_TEST_TIMEOUT_MS,
  );

  test("a JSON body with a Content-Length over the cap fails without reading it", async () => {
    // Bun sets Content-Length from the 1000-byte body.
    const r = await fetchJsonDocument(createPublicFetcher(), `${base()}/object`, 500);
    expect(r).toMatchObject({ status: "error" });
    expect((r as { detail: string }).detail).toContain("larger than 500 bytes");
  });

  test("the JSON cap counts bytes, not UTF-16 units", async () => {
    // {"s":"éééééééééé"} is 18 UTF-16 units but 28 bytes.
    const f = createPublicFetcher();
    expect(await fetchJsonDocument(f, `${base()}/utf8.json`, 20)).toMatchObject({
      status: "error",
    });
    expect(await fetchJsonDocument(f, `${base()}/utf8.json`, 28)).toMatchObject({ status: "ok" });
  });

  test("readBodyCapped stops at the cap and keeps what it read", async () => {
    const response = await fetch(`${base()}/endless.json`);
    const body = await readBodyCapped(response, 100_000);
    expect(body.exceeded).toBe(true);
    expect(body.bytes.length).toBe(100_000);
  });

  test(
    "a 206 that streams past the asked length fails as a fetch failure, and the stream is cancelled",
    async () => {
      const f = withBodyCaps(createPublicFetcher());
      await expect(f(`${base()}/endless-206`, rangeInit("bytes=0-9"))).rejects.toThrow(
        "more than 10 bytes",
      );
      await untilCancelled();
      expect(streamCancelled).toBe(true);
      expect(streamEnded).toBe(false);
    },
    CANCEL_TEST_TIMEOUT_MS,
  );

  test("a 206 whose Content-Length differs from the asked length fails", async () => {
    const f = withBodyCaps(createPublicFetcher());
    await expect(f(`${base()}/long-206`, rangeInit("bytes=0-9"))).rejects.toThrow(
      "Content-Length 20, expected 10",
    );
  });

  test(
    "a 200 answer to a Range request keeps its status and is cut at the asked length",
    async () => {
      const f = withBodyCaps(createPublicFetcher());
      const r = await f(`${base()}/endless-200`, rangeInit("bytes=0-9"));
      expect(r.status).toBe(200);
      expect(new Uint8Array(await r.arrayBuffer()).length).toBe(10);
      await untilCancelled();
      expect(streamCancelled).toBe(true);
      expect(streamEnded).toBe(false);
      // A whole 1000-byte object announced by Content-Length is not read at all.
      const whole = await f(`${base()}/whole-200`, rangeInit("bytes=0-9"));
      expect(whole.status).toBe(200);
      expect(new Uint8Array(await whole.arrayBuffer()).length).toBe(0);
    },
    CANCEL_TEST_TIMEOUT_MS,
  );

  test("a suffix range is bounded by its length, and honest reads are unchanged", async () => {
    const f = withBodyCaps(createPublicFetcher());
    const ok = await f(`${base()}/object`, rangeInit("bytes=10-19"));
    expect(ok.status).toBe(206);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(OBJECT.slice(10, 20));
    await expect(f(`${base()}/endless-206`, rangeInit("bytes=-16"))).rejects.toThrow(
      "more than 16 bytes",
    );
  });

  test("a Range form other than bytes=a-b and bytes=-N is refused", async () => {
    const f = withBodyCaps(createPublicFetcher());
    await expect(f(`${base()}/object`, rangeInit("bytes=5-"))).rejects.toThrow("refused Range");
  });

  test("a request without Range is bounded too", async () => {
    const f = withBodyCaps(createPublicFetcher(), 100);
    await expect(f(`${base()}/endless.json`)).rejects.toThrow("more than 100 bytes");
    const small = await withBodyCaps(createPublicFetcher(), 1000)(`${base()}/doc.json`);
    expect(await small.json()).toEqual({ a: 1 });
  });
});
