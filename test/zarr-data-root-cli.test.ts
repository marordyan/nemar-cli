/**
 * `nemar zarr data-root` as a real subprocess through the CLI entry, with an isolated
 * NEMAR_CONFIG_DIR. Needs no network: the command only reads and writes the config file. The child
 * is still pointed at a dead loopback address, so the notices read every command starts can never
 * reach the production API from a config that names none (#2935).
 *
 * CI TIER: process. It spawns the CLI; offline.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

setDefaultTimeout(60_000);

const REPO_ROOT = join(import.meta.dir, "..");
let tmp: string;
let configDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nemar-data-root-"));
  configDir = join(tmp, "config");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function nemar(args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", join(REPO_ROOT, "src/index.ts"), "zarr", "data-root", ...args],
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      NEMAR_CONFIG_DIR: configDir,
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
const config = () => JSON.parse(readFileSync(join(configDir, "config.json"), "utf8"));

describe("nemar zarr data-root", () => {
  test("unset: refuses with the way to set one", async () => {
    const r = await nemar([]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("No data root is set");
    expect(r.stdout + r.stderr).toContain("nemar zarr data-root <dir>");
  });

  test("save writes the top-level key and leaves accounts alone", async () => {
    mkdirConfig({
      activeAccount: "alice",
      accounts: { alice: { apiUrl: "https://api.nemar.org" } },
    });
    const dir = join(tmp, "data");
    const saved = await nemar([dir]);
    expect(saved.exitCode).toBe(0);
    expect(saved.stdout).toContain(dir);
    const c = config();
    expect(c.zarrDataRoot).toBe(dir);
    expect(c.accounts).toEqual({ alice: { apiUrl: "https://api.nemar.org" } });
    expect(c.activeAccount).toBe("alice");
    expect(existsSync(dir)).toBe(true);

    const shown = await nemar([]);
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toContain(`Data root: ${dir} (from your config file)`);
  });

  test("a relative path is refused and nothing is saved", async () => {
    const r = await nemar(["relative/dir"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("absolute");
    expect(existsSync(join(configDir, "config.json")) && config().zarrDataRoot).toBeFalsy();
  });

  test("the environment overrides config and the output names both; config is not rewritten", async () => {
    const saved = join(tmp, "saved");
    const fromEnv = join(tmp, "env");
    await nemar([saved]);
    const r = await nemar([], { NEMAR_ZARR_DATA_ROOT: fromEnv });
    expect(r.stdout).toContain(
      `Data root: ${fromEnv} (from the NEMAR_ZARR_DATA_ROOT environment variable)`,
    );
    expect(r.stdout).toContain(`Saved in config: ${saved}`);
    expect(config().zarrDataRoot).toBe(saved);
  });

  test("the flag overrides the environment", async () => {
    const fromEnv = join(tmp, "env");
    const fromFlag = join(tmp, "flag");
    const r = await nemar(["--data-root", fromFlag, "--json"], { NEMAR_ZARR_DATA_ROOT: fromEnv });
    expect(JSON.parse(r.stdout)).toEqual({ path: fromFlag, source: "flag" });
  });

  test("a bad saved root names the config file, prints the raw value and exits 1", async () => {
    mkdirConfig({ zarrDataRoot: "relative/root" });
    const r = await nemar([]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toContain("Saved in config: relative/root");
    expect(r.stdout + r.stderr).toContain(
      `the saved data root in ${join(configDir, "config.json")} is not an absolute path: relative/root`,
    );
    // The environment can still override it.
    const ok = await nemar([], { NEMAR_ZARR_DATA_ROOT: join(tmp, "env") });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain("Saved in config: relative/root");
  });

  test("a directory together with --data-root is refused", async () => {
    const r = await nemar([join(tmp, "a"), "--data-root", join(tmp, "b")]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("not both");
    expect(existsSync(join(configDir, "config.json")) && config().zarrDataRoot).toBeFalsy();
  });

  test("saving while the environment is set notes the override", async () => {
    const r = await nemar([join(tmp, "a")], { NEMAR_ZARR_DATA_ROOT: join(tmp, "b") });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("overrides the saved root");
  });
});

function mkdirConfig(content: object) {
  const { mkdirSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify(content));
}
