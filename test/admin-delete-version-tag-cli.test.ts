/** CI TIER: process. Exercise the admin CLI against a loopback HTTP server. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

const CLI = join(import.meta.dir, "../src/index.ts");
const ID = "nm001234";
const TAG = "v1.0.0";
const KEY = "version-tag-cli-test-key";
const PATH = `/admin/datasets/${ID}/version-tag/delete`;
const PLAN = {
  dataset_id: ID,
  dry_run: true,
  tags: [
    { tag: TAG, commit: "abcdef012345".repeat(3), release_id: 77 },
    { tag: "v1.0.1", commit: "abcdef987654".repeat(3), release_id: null },
  ],
  archive: null,
};

async function invoke(args: string[], body: unknown = PLAN, status = 200) {
  const dir = mkdtempSync(join(tmpdir(), "nemar-delete-version-tag-cli-"));
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "GET") {
        requests.push({ method: req.method, path });
        if (path === "/notices") return Response.json({ notices: [] });
      }
      if (path === PATH && req.method === "POST") {
        requests.push({ method: req.method, path, body: await req.json() });
        if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        return Response.json(body, { status });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        activeAccount: "local",
        accounts: { local: { apiKey: KEY } },
      }),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "run",
        CLI,
        "admin",
        "rework",
        "delete-version-tag",
        ...args,
      ],
      {
        env: {
          HOME: dir,
          TMPDIR: dir,
          NEMAR_CONFIG_DIR: dir,
          NEMAR_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          [API_URL_OVERRIDE_ENV]: server.url.origin,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr, requests: requests.filter((req) => req.path !== "/notices") };
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("dry run lists tags without modifying them", async () => {
  const { exit, stdout, stderr, requests } = await invoke([ID]);
  expect([exit, stderr]).toEqual([0, ""]);
  expect(requests).toEqual([{ method: "POST", path: PATH, body: { dry_run: true } }]);
  expect(stdout).toContain("v1.0.0  abcdef012345  release 77");
  expect(stdout).toContain("v1.0.1  abcdef987654  no release");
  expect(stdout).toContain("Nothing was changed. Re-run with --apply --reason <why>.");
});

test("--json prints the complete dry-run body for a named tag", async () => {
  const body = {
    ...PLAN,
    tags: PLAN.tags.slice(0, 1),
    archive: { key: "nm001234/archives/nm001234_v1.0.0.zip", present: true },
    future_field: "preserved",
  };
  const { exit, stdout, stderr, requests } = await invoke([ID, TAG, "--json"], body);
  expect([exit, stderr]).toEqual([0, ""]);
  expect(requests).toEqual([{ method: "POST", path: PATH, body: { dry_run: true, tag: TAG } }]);
  expect(JSON.parse(stdout)).toEqual(body);
});

test.each([
  { label: "reason", args: [ID, TAG, "--apply", "--yes"], message: "--reason is required" },
  { label: "tag", args: [ID, "--apply", "--reason", "x", "--yes"], message: "A tag is required" },
])("--apply without a $label makes no request", async ({ args, message }) => {
  const { exit, stdout, stderr, requests } = await invoke(args);
  expect([exit, stdout, requests]).toEqual([1, "", []]);
  expect(stderr).toContain(message);
});

test("confirmed apply sends the reason and reports all stages", async () => {
  const response = {
    ...PLAN,
    dry_run: false,
    stages: { release: "deleted", tag: "deleted", archive: "deleted" },
  };
  const { exit, stdout, stderr, requests } = await invoke(
    ["--apply", "--reason", "x", "--yes", ID, TAG],
    response,
  );
  expect([exit, stderr]).toEqual([0, ""]);
  expect(requests).toEqual([
    { method: "POST", path: PATH, body: { tag: TAG, dry_run: false, reason: "x" } },
  ]);
  expect(stdout).toContain("release: deleted\ntag: deleted\narchive: deleted");
});

test("409 prints publication evidence to stderr", async () => {
  const { exit, stdout, stderr } = await invoke(
    [ID, TAG, "--json"],
    {
      error: "dataset_published",
      evidence: ["first_published"],
    },
    409,
  );
  expect([exit, stdout]).toEqual([1, ""]);
  expect(stderr).toContain("dataset_published");
  expect(stderr).toContain("first_published");
});

test("502 prints the failure and partial progress to stderr", async () => {
  const { exit, stdout, stderr } = await invoke(
    ["--apply", "--reason", "x", "--yes", ID, TAG],
    {
      error: "tag_delete_failed",
      stages: { release: "deleted", tag: "failed", archive: "not_run" },
    },
    502,
  );
  expect([exit, stdout]).toEqual([1, ""]);
  expect(stderr).toContain("tag_delete_failed");
  expect(stderr).toContain("release: deleted\ntag: failed\narchive: not_run");
});
