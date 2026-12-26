/**
 * The startup cleanup that drops a leftover top-level `apiUrl` from the config never prints a
 * custom value: a URL setting can hold a secret in any part. The real CLI as a subprocess with an
 * isolated NEMAR_CONFIG_DIR; `nemar zarr data-root` only reads the config, and the notices read
 * every command starts goes to a dead loopback address (#2935).
 *
 * CI TIER: process. It spawns the CLI; offline.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

setDefaultTimeout(60_000);

const REPO_ROOT = join(import.meta.dir, "..");
const SECRET = "s3cr3t-do-not-print";
let configDir: string;
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "nemar-stale-url-"));
});
afterEach(() => rmSync(configDir, { recursive: true, force: true }));

/** Run a command over a config whose top-level `apiUrl` is left over beside an account. */
async function cleanup(topLevel: string) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      activeAccount: "alice",
      accounts: { alice: { apiUrl: "https://api.nemar.org" } },
      apiUrl: topLevel,
    }),
  );
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", join(REPO_ROOT, "src/index.ts"), "zarr", "data-root"],
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      NEMAR_CONFIG_DIR: configDir,
      NEMAR_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      [API_URL_OVERRIDE_ENV]: "http://127.0.0.1:9",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const after = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));
  expect(after.apiUrl).toBeUndefined();
  return { stdout, stderr };
}

describe("the message about a removed top-level apiUrl", () => {
  test("names a custom value instead of printing it", async () => {
    const r = await cleanup(`https://user:${SECRET}@api.example.invalid/${SECRET}?key=${SECRET}`);
    expect(r.stderr).toContain(
      "removed stale top-level apiUrl from config (was: the saved API URL)",
    );
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  test("still shows a built-in address", async () => {
    const r = await cleanup("https://api.nemar.org");
    expect(r.stderr).toContain(
      "removed stale top-level apiUrl from config (was: https://api.nemar.org)",
    );
  });
});
