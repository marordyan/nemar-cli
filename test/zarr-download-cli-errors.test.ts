/**
 * What the CLI says when `nemar zarr download` cannot start because of a setting, and that the
 * BIDS download has no `--zarr` flag (ADR 0198 decision 4). Real subprocesses through the CLI
 * entry with an isolated NEMAR_CONFIG_DIR. Nothing here needs a network: each command stops
 * before its first request, and the notices read every command starts goes to a dead loopback
 * address (#2935).
 *
 * CI TIER: process. It spawns the CLI; offline.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

setDefaultTimeout(60_000);

const REPO_ROOT = join(import.meta.dir, "..");
const SECRET = "s3cr3t-do-not-print";
let tmp: string;
let work: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nemar-zarr-errors-"));
  work = join(tmp, "work");
  mkdirSync(work);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function nemar(args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", join(REPO_ROOT, "src/index.ts"), ...args],
    // Outside the repository, so a download that started by mistake would show up here.
    cwd: work,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      NEMAR_CONFIG_DIR: join(tmp, "config"),
      NEMAR_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      [API_URL_OVERRIDE_ENV]: "http://127.0.0.1:9",
      ...extra,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { stdout, stderr, exitCode: await proc.exited };
}

describe("nemar zarr download with a refused NEMAR_ZARR_BASE", () => {
  test.each([[[]], [["--json"]]])(
    "reports a configuration error, not a crash (%j)",
    async (flags) => {
      const root = join(tmp, "data");
      const r = await nemar(["zarr", "download", "nm000104", "--data-root", root, ...flags], {
        NEMAR_ZARR_BASE: `http://example.invalid/${SECRET}`,
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("Error: NEMAR_ZARR_BASE: only https");
      expect(r.stderr).toContain("Fix or unset that environment variable.");
      expect(r.stderr).not.toContain("Unexpected error");
      expect(r.stdout + r.stderr).not.toContain("attach the log");
      expect(r.stdout + r.stderr).not.toContain(SECRET);
      expect(r.stdout).toBe("");
    },
  );
});

describe("--zarr is not a flag of the BIDS download", () => {
  test.each([[["dataset", "download"]], [["download"]]])(
    "`nemar %j <id> --zarr` is an unknown option and writes nothing",
    async (command) => {
      const root = join(tmp, "data");
      const r = await nemar([...command, "nm000104", "--zarr"], { NEMAR_ZARR_DATA_ROOT: root });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("unknown option '--zarr'");
      expect(readdirSync(work)).toEqual([]);
      expect(readdirSync(tmp).sort()).not.toContain("data");
    },
  );
});
