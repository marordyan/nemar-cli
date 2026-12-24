// CI TIER: unit-pure. Uses only local git-annex repositories.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { getAnnexKeysForPaths, listAnnexedKeys } from "../src/lib/git-annex/transfer";
import { makeScratch, run, trackedRepo } from "./helpers/annex-repo";

const scratch = makeScratch("nemar-annexed-keys");
const phantomKey = "MD5E-s3--0123456789abcdef0123456789abcdef.edf";
const odd = `x\n${phantomKey}\ty.edf`;
let dir: string;
let oddKey: string;

async function findKey(repo: string, path: string): Promise<string> {
  const { exitCode, stderr, stdout } = await run(
    ["git", "annex", "find", "--format=${key}\\000", "--", path],
    repo,
  );
  if (exitCode !== 0) throw new Error(`git annex find failed: ${stderr.trim() || exitCode}`);
  expect(stdout.length).toBeGreaterThan(1);
  expect(stdout.indexOf("\0")).toBe(stdout.length - 1);
  return stdout.slice(0, -1);
}

beforeAll(async () => {
  dir = await trackedRepo(scratch.root, "newline", { "a.edf": 3_000, [odd]: 3_000 });
  oddKey = await findKey(dir, odd);
}, 60_000);
afterAll(() => scratch.cleanup());

test("listAnnexedKeys keeps a newline and tab in the path without adding a phantom key", async () => {
  const keys = await listAnnexedKeys(dir);
  expect(keys).toEqual(
    new Map([
      ["a.edf", await findKey(dir, "a.edf")],
      [odd, oddKey],
    ]),
  );
  expect([...keys.values()]).not.toContain(phantomKey);
});

test("getAnnexKeysForPaths keeps a newline and tab in the requested path", async () => {
  expect(await getAnnexKeysForPaths(dir, [odd])).toEqual(new Map([[odd, oddKey]]));
});

test("both listings keep a tab with no newline in the path", async () => {
  const tab = "tab\tname.edf";
  const tabRepo = await trackedRepo(scratch.root, "tab", { [tab]: 3_000 });
  const expected = new Map([[tab, await findKey(tabRepo, tab)]]);
  expect(await listAnnexedKeys(tabRepo)).toEqual(expected);
  expect(await getAnnexKeysForPaths(tabRepo, [tab])).toEqual(expected);
}, 60_000);
