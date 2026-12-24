/**
 * CI TIER: unit-pure. The child processes use only loopback and pre-aborted
 * foreign requests, including when a preload is missing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NETWORK_GUARD_MESSAGE,
  allowLiveHosts as declareLive,
  allowPublicReadHosts as declarePublicRead,
  expectNetworkRefusal,
  networkVerdict,
} from "../../test/helpers/network-guard";

// The workflow's routing marker must appear only in the tests that use the live API.
const apiOverride = ["TEST", "API", "URL"].join("_");
const STAGING = "https://nemar-api-dev.sccn-org.workers.dev";
const RESEND = "https://api.resend.com";
const PRODUCTION = "https://api.nemar.org";
const DATA = "https://data.nemar.org";
const CLOUDFLARE = "https://api.cloudflare.com";
const DASHBOARD = "https://dashboard.nemar.org";
const BUCKET = "https://nemar.s3.us-east-2.amazonaws.com";
const S3 = "https://s3.us-east-2.amazonaws.com";

test.each([
  ["http://127.0.0.1:1/", undefined, [], true],
  ["http://localhost/", undefined, [], true],
  ["http://[::1]/", undefined, [], true],
  ["https://x.invalid/", undefined, [], true],
  ["file:///tmp/example", undefined, [], true],
  ["data:text/plain,local", undefined, [], true],
  ["blob:example", undefined, [], true],
  ["s3://nemar/x", undefined, [], false],
  ["a broken URL", undefined, [], false],
  [`${RESEND}/emails`, RESEND, [], false],
  [`${RESEND}/emails`, undefined, ["api.resend.com"], false],
  [`${PRODUCTION}/x`, PRODUCTION, [], false],
  [`${CLOUDFLARE}/x`, CLOUDFLARE, ["api.cloudflare.com"], false],
  [`${DASHBOARD}/x`, DASHBOARD, ["dashboard.nemar.org"], false],
  [`${BUCKET}/x`, BUCKET, ["nemar.s3.us-east-2.amazonaws.com"], false],
  ["https://nemar.s3-us-east-2.amazonaws.com/x", undefined, [], false],
  [`${S3}/nemar/x`, S3, ["s3.us-east-2.amazonaws.com"], false],
  [`${S3}/%6Eemar/x`, S3, [], false],
  [`${S3}/nemar-dev/x`, S3, [], true],
  [`${STAGING}/x`, STAGING, [], true],
  [`${STAGING}/x`, undefined, [], false],
  ["https://undefined/x", "undefined", [], false],
  ["https://allowed.example./x", undefined, ["allowed.example"], true],
  ["https://sibling.example/x", undefined, ["allowed.example"], false],
] as const)("judges %s with override %s and declarations %j", (url, override, declared, allow) => {
  expect(networkVerdict(url, { [apiOverride]: override }, new Set<string>(declared)).allow).toBe(
    allow,
  );
});

test.each([
  ["api.resend.com", "test"],
  ["API.NEMAR.ORG.", "test"],
  ["api.cloudflare.com", "test"],
  ["dashboard.nemar.org", "test"],
  ["nemar.s3.us-east-2.amazonaws.com", "test"],
  ["nemar-api-dev.sccn-org.workers.dev", "test"],
  ["*.example.org", "test"],
  ["example.org", "  "],
])("rejects an invalid live declaration for %s", (host, why) => {
  expect(() => declareLive([host], why)).toThrow(TypeError);
});

test.each(["api.resend.com", "api.nemar.org", "nemar.s3.us-east-2.amazonaws.com", "example.org"])(
  "rejects a public read declaration for %s",
  (host) => {
    expect(() => declarePublicRead([host], "test")).toThrow(TypeError);
  },
);

test("the public read door only allows anonymous GET and HEAD to declared data hosts", () => {
  const publicRead = {
    hosts: new Set(["data.nemar.org", "zarr.nemar.org"]),
    method: "GET",
    headers: undefined,
  };
  const noLiveHosts = new Set<string>();
  expect(networkVerdict(`${DATA}/x`, {}, noLiveHosts).allow).toBe(false);
  expect(networkVerdict(`${DATA}/x`, {}, noLiveHosts, publicRead).allow).toBe(true);
  expect(
    networkVerdict("https://zarr.nemar.org/x", {}, noLiveHosts, { ...publicRead, method: "HEAD" })
      .allow,
  ).toBe(true);
  expect(networkVerdict(`${PRODUCTION}/x`, {}, noLiveHosts, publicRead).allow).toBe(false);
  expect(
    networkVerdict(`${DATA}/x`, {}, noLiveHosts, { ...publicRead, method: "POST" }).allow,
  ).toBe(false);
  for (const name of ["authorization", "Cookie", "x-api-key", "X-Webhook-Token"]) {
    expect(
      networkVerdict(`${DATA}/x`, {}, noLiveHosts, {
        ...publicRead,
        headers: { [name]: "credential" },
      }).allow,
    ).toBe(false);
  }
});

test("allows a loopback explicit proxy to receive a permitted fetch", async () => {
  const requests: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests.push(request.url);
      return new Response("proxied");
    },
  });
  try {
    const target = "http://127.0.0.1:1/probe";
    for (const option of [proxy.url.origin, { url: proxy.url.origin }]) {
      const res = await fetch(target, { proxy: option, signal: AbortSignal.timeout(2000) });
      expect(await res.text()).toBe("proxied");
    }
    expect(requests).toHaveLength(2);
    await expectNetworkRefusal(() =>
      fetch(BUCKET, {
        proxy: proxy.url.origin,
        signal: AbortSignal.abort(new Error("aborted before network")),
      }),
    );
    expect(requests).toHaveLength(2);
  } finally {
    proxy.stop(true);
  }
});

test("refuses a non-loopback explicit proxy for a loopback fetch", async () => {
  const url = "http://proxy.invalid:3128";
  const signal = AbortSignal.abort(new Error("aborted before network"));
  for (const proxy of [url, { url }]) {
    await expectNetworkRefusal(() => fetch("http://127.0.0.1:1/probe", { proxy, signal }));
  }
});

const ROOT = join(import.meta.dir, "../..");
const GUARD = join(ROOT, "test/helpers/network-guard.ts");

// A pre-aborted request keeps a missing or permissive preload offline too.
const FIXTURE = `
import { expect, test } from "bun:test";
import {
  allowLiveHosts as declareLive,
  allowPublicReadHosts as declarePublicRead,
  expectNetworkRefusal,
} from ${JSON.stringify(GUARD)};
if (process.cwd() === ${JSON.stringify(ROOT.replace(/\/$/, ""))}) process.env.NEUROBAGEL_LIVE = "1";
const optedIn = process.env.NEUROBAGEL_LIVE === "1";
declareLive(["declared.example"], "Exercise the file's live declaration offline.");
if (optedIn) declarePublicRead(["data.nemar.org"], "Exercise the public read opt-in offline.");
const signal = AbortSignal.abort(new Error("aborted before network"));

test("Resend POST rejects before the network", async () => {
  await expectNetworkRefusal(() => fetch("${RESEND}/emails", { method: "POST", signal }));
  process.env.RESEND_API_KEY = "re_fake_but_real_looking";
  const request = new Request("${RESEND}/domains", {
    headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY },
    signal,
  });
  await expectNetworkRefusal(() => fetch(request, { signal }));
});

test("catching a refusal still fails the test", async () => {
  await fetch(new URL("${RESEND}/emails"), { method: "POST", signal }).catch(() => {});
  await expectNetworkRefusal(() => fetch("${RESEND}/emails", { signal }));
});

test("loopback fetch remains available", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local") });
  try {
    expect(await (await fetch(server.url)).text()).toBe("local");
    const read = () => fetch("${DATA}/x", { signal });
    if (optedIn) await expect(read()).rejects.toThrow("aborted before network");
    else await expectNetworkRefusal(read);
    await expectNetworkRefusal(() => fetch(new Request("${DATA}/x", {
      headers: { Authorization: "Bearer example" }, signal,
    }), { signal }));
    await expectNetworkRefusal(() => fetch("${DATA}/x", { method: "POST", signal }));
    await expectNetworkRefusal(() => fetch("${PRODUCTION}/x", { signal }));
    await expectNetworkRefusal(() => fetch("${BUCKET}/x", { signal }));
    const s3 = {
      endpoint: server.url.origin,
      region: "us-east-1",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    };
    await expectNetworkRefusal(() => fetch("s3://nemar/x", { s3, signal }));
    await expectNetworkRefusal(() => fetch("s3://nemar/x", { s3, signal, unix: "missing.sock" }));
    console.log("checked public read with opt-in " + optedIn);

    const api = ${JSON.stringify(apiOverride)};
    const fetchStaging = () => fetch("${STAGING}/x", { signal });
    await expectNetworkRefusal(fetchStaging);
    process.env[api] = "${STAGING}";
    await expect(fetchStaging()).rejects.toThrow("aborted before network");
    delete process.env[api];
    await expectNetworkRefusal(fetchStaging);

    const declared = fetch("https://declared.example/x", { signal });
    await expect(declared).rejects.toThrow("aborted before network");
    await expectNetworkRefusal(() => fetch("https://sibling.example/x", { signal }));
  } finally {
    server.stop(true);
  }
});
`;

describe("the Bun preloads", () => {
  let dir: string;
  let fixture: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "nemar-network-guard-"));
    fixture = join(dir, "network-fixture.test.ts");
    writeFileSync(fixture, FIXTURE);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test.each([".", "backend"])("loads the guard from %s", async (cwd) => {
    const proc = Bun.spawn(["bun", "test", fixture], {
      cwd: join(ROOT, cwd),
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr).toBe(1);
    expect(stderr).toContain("(pass) Resend POST rejects before the network");
    expect(stderr).toContain(`${NETWORK_GUARD_MESSAGE} during this test: ${RESEND}`);
    expect(stderr).toContain("(fail) catching a refusal still fails the test");
    expect(stderr).toContain("(pass) loopback fetch remains available");
    expect(stdout).toContain(`checked public read with opt-in ${cwd === "."}`);
    expect(stderr).toMatch(/\b2 pass\b/);
    expect(stderr).toMatch(/\b1 fail\b/);
    const diagnostics = `${stdout}\n${stderr}`
      .split("\n")
      .filter((line) => line.includes("network-guard:"));
    for (const line of diagnostics) {
      expect(line).not.toMatch(/\/emails|\/domains|re_fake_but_real_looking/);
    }
  });

  test.each([
    ["finishes", false],
    ["throws", true],
  ] as const)("isolates a live declaration when file evaluation %s", (_, throws) => {
    const declaringFile = join(dir, "01-declares-host.test.ts");
    const nextFile = join(dir, "02-without-declaration.test.ts");
    const probe = `
const probe = () => fetch("https://declared.example/x", {
  signal: AbortSignal.abort(new Error("aborted before network")),
});
`;
    writeFileSync(
      declaringFile,
      `
import { expect, test } from "bun:test";
import { allowLiveHosts as declareLive } from ${JSON.stringify(GUARD)};
${probe}
declareLive(["declared.example"], "Exercise the file's probe offline.");
await expect(probe()).rejects.toThrow("aborted before network");
${throws ? 'throw new Error("declaring file threw");' : 'test("file-scope probe passed the guard", () => {});'}
`,
    );
    writeFileSync(
      nextFile,
      `
import { test } from "bun:test";
import { expectNetworkRefusal } from ${JSON.stringify(GUARD)};
${probe}
await expectNetworkRefusal(probe);
test("host is refused in the next file", () => expectNetworkRefusal(probe));
`,
    );

    const proc = Bun.spawnSync(["bun", "test", declaringFile, nextFile], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, NO_COLOR: "1" },
      stderr: "pipe",
    });
    const stderr = proc.stderr.toString();
    expect(proc.exitCode, stderr).toBe(throws ? 1 : 0);
    expect(stderr).toContain(
      throws ? "error: declaring file threw" : "(pass) file-scope probe passed the guard",
    );
    expect(stderr, stderr).toContain("(pass) host is refused in the next file");
  });
});
