/**
 * Logging out keeps the saved Zarr data root (ADR 0196): it describes this machine's disk,
 * not an account. Real config file in an isolated NEMAR_CONFIG_DIR.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetStoreCacheForTesting, clearAllConfig, clearConfig } from "../src/lib/config";

let dir: string;
const previous = process.env.NEMAR_CONFIG_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nemar-config-dataroot-"));
  process.env.NEMAR_CONFIG_DIR = dir;
  __resetStoreCacheForTesting();
});
afterEach(() => {
  if (previous === undefined) delete process.env.NEMAR_CONFIG_DIR;
  else process.env.NEMAR_CONFIG_DIR = previous;
  __resetStoreCacheForTesting();
  rmSync(dir, { recursive: true, force: true });
});

function write(content: object) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(content));
}
const read = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));

describe("logout keeps zarrDataRoot", () => {
  const twoAccounts = {
    activeAccount: "alice",
    accounts: {
      alice: { apiUrl: "https://api.nemar.org", apiKey: "a" },
      bob: { apiUrl: "https://api.nemar.org", apiKey: "b" },
    },
    zarrDataRoot: "/data/nemar",
  };

  test("logging out the last account", () => {
    write({ ...twoAccounts, accounts: { alice: twoAccounts.accounts.alice } });
    clearConfig();
    const c = read();
    expect(c.accounts ?? {}).toEqual({});
    expect(c.zarrDataRoot).toBe("/data/nemar");
  });

  test("logging out one of two accounts", () => {
    write(twoAccounts);
    clearConfig();
    const c = read();
    expect(Object.keys(c.accounts)).toEqual(["bob"]);
    expect(c.zarrDataRoot).toBe("/data/nemar");
  });

  test("logging out every account", () => {
    write(twoAccounts);
    clearAllConfig();
    const c = read();
    expect(c.accounts ?? {}).toEqual({});
    expect(c.activeAccount).toBeUndefined();
    expect(c.zarrDataRoot).toBe("/data/nemar");
  });

  test("with no data root saved, nothing is added", () => {
    const { zarrDataRoot: _, ...noRoot } = twoAccounts;
    write(noRoot);
    clearAllConfig();
    expect(read().zarrDataRoot).toBeUndefined();
  });
});
