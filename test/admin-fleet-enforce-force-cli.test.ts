/** CI TIER: process. Spawns the CLI against a loopback HTTP server. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

const CLI = join(import.meta.dir, "../src/index.ts");
const DATASET = "nm000103";
const BULK_DATASET = "nm099901";
const KEY = "nm_local-fleet-enforce-force-test";
const ENFORCE = `/admin/datasets/${DATASET}/enforce`;
const REVALIDATE = `/admin/datasets/${DATASET}/revalidate`;

async function invokeFleet(args: string[], datasetId = DATASET) {
  const dir = mkdtempSync(join(tmpdir(), "nemar-fleet-enforce-cli-"));
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      const body = req.body === null ? null : await req.json();
      requests.push({ method: req.method, path: pathname + search, body });
      if (req.method === "GET" && pathname === "/notices") {
        return Response.json({ notices: [] });
      }
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (req.method === "GET" && pathname === "/datasets") {
        return Response.json({
          datasets: [{ dataset_id: datasetId, visibility: "public" }],
          total_count: 1,
        });
      }
      if (req.method === "POST" && pathname === `/admin/datasets/${datasetId}/revalidate`) {
        return Response.json({
          dataset_id: datasetId,
          head_sha: "a".repeat(40),
          triggered_by: "dispatch",
        });
      }
      if (req.method === "POST" && pathname === `/admin/datasets/${datasetId}/enforce`) {
        return Response.json({
          dataset_id: datasetId,
          result: {
            visibility: "public",
            defaultBranch: "main",
            steps: { branch_ruleset: { status: "ok" } },
          },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ activeAccount: "local", accounts: { local: { apiKey: KEY } } }),
    );
    const proc = Bun.spawn(
      [process.execPath, "--no-env-file", "run", CLI, "admin", "fleet", ...args],
      {
        cwd: dir,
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
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exit, stdout, stderr, requests };
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

const notices = { method: "GET", path: "/notices", body: null };

test("fleet enforce forwards --force on a single apply", async () => {
  const { exit, requests } = await invokeFleet(["enforce", DATASET, "--apply", "--force"]);
  expect(exit).toBe(0);
  expect(requests).toEqual([
    notices,
    { method: "POST", path: `${ENFORCE}?force=true`, body: { dry_run: false } },
  ]);
});

test("fleet enforce omits the query without --force", async () => {
  const { exit, requests } = await invokeFleet(["enforce", DATASET, "--apply"]);
  expect(exit).toBe(0);
  expect(requests).toEqual([notices, { method: "POST", path: ENFORCE, body: { dry_run: false } }]);
});

test("fleet enforce refuses bulk --force before enforcement", async () => {
  const { exit, stderr, requests } = await invokeFleet(["enforce", "--all", "--force"]);
  expect(exit).toBe(1);
  expect(stderr.split("\n")[0]).toBe("Error: --force applies to a single dataset");
  expect(requests).toEqual([notices]);
});

test("fleet revalidate forwards --force when applying after a green check", async () => {
  const { exit, stdout, requests } = await invokeFleet([
    "revalidate",
    DATASET,
    "--force",
    "--enforce",
    "--apply",
  ]);
  expect(exit).toBe(0);
  expect(stdout).toContain("locked=1");
  expect(requests).toEqual([
    notices,
    { method: "POST", path: `${REVALIDATE}?force=true`, body: null },
    { method: "POST", path: ENFORCE, body: { dry_run: true } },
    { method: "POST", path: `${ENFORCE}?force=true`, body: { dry_run: false } },
  ]);
});

test("bulk fleet revalidate forwards --force only on the enforce apply", async () => {
  const { exit, stdout, requests } = await invokeFleet(
    ["revalidate", "--all", "--force", "--enforce", "--apply"],
    BULK_DATASET,
  );
  const enforce = `/admin/datasets/${BULK_DATASET}/enforce`;
  expect(exit).toBe(0);
  expect(requests.filter(({ path }) => path.startsWith(enforce))).toEqual([
    { method: "POST", path: enforce, body: { dry_run: true } },
    { method: "POST", path: `${enforce}?force=true`, body: { dry_run: false } },
  ]);
  expect(stdout).toContain("locked=1");
}, 110_000);
