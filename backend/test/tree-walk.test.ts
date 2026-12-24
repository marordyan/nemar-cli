// CI TIER: unit-pure
import { afterEach, describe, expect, test } from "bun:test";
import {
  TREE_WALK_MAX_REQUESTS,
  TreeUncheckedError,
  findTreeBlob,
  getTreeAtRef,
  requireCompleteTree,
} from "../src/services/github";
import { TRUNCATED_ONLY_PATH, githubTreeStandin, wideTree } from "./helpers/github-tree-standin";

const REPO = "nm099970";
const PAT = "tree-walk-test-token";
const globals = globalThis as typeof globalThis & { NEMAR_GITHUB_API_URL?: string };
const originalUrl = globals.NEMAR_GITHUB_API_URL;
let standin: ReturnType<typeof githubTreeStandin> | undefined;

function start(...args: Parameters<typeof githubTreeStandin>) {
  standin = githubTreeStandin(...args);
  globals.NEMAR_GITHUB_API_URL = standin.url;
  return standin;
}

afterEach(() => {
  globals.NEMAR_GITHUB_API_URL = originalUrl;
  standin?.stop();
});

const readTree = () => getTreeAtRef(REPO, "main", PAT);

describe("GitHub tree walk", () => {
  test("keeps the recursive listing order and uses one request for a complete tree", async () => {
    const github = start(
      REPO,
      { child: { "nested.txt": "a" }, "root.txt": "b" },
      {
        submodule: "submodule",
      },
    );
    const result = await readTree();
    expect(result).toMatchObject({ status: "complete", repo: REPO, ref: "main", treeRequests: 1 });
    expect(requireCompleteTree(result).map((entry) => entry.path)).toEqual([
      "child/nested.txt",
      "root.txt",
    ]);
    expect(github.requestedTrees).toEqual([{ sha: github.treeSha(), recursive: true }]);
  });

  test("walks nested truncations, prefixing paths and discarding truncated payloads", async () => {
    const github = start(
      REPO,
      {
        "root.txt": "a",
        outer: { "outer.txt": "b", inner: { "inner.txt": "c", deep: { "deep.txt": "d" } } },
        other: { "other.txt": "e" },
      },
      { submodule: "submodule" },
    );
    const order = [
      ["", true],
      ["", false],
      ["outer", true],
      ["other", true],
      ["outer", false],
      ["outer/inner", true],
      ["outer/inner", false],
      ["outer/inner/deep", true],
    ] as const;
    for (const dir of ["", "outer", "outer/inner"]) {
      github.recursiveTruncations.add(github.treeSha(dir));
    }
    const result = await readTree();
    expect(result).toMatchObject({ status: "complete", treeRequests: 8 });
    expect(requireCompleteTree(result).map((entry) => entry.path)).toEqual([
      "root.txt",
      "other/other.txt",
      "outer/outer.txt",
      "outer/inner/inner.txt",
      "outer/inner/deep/deep.txt",
    ]);
    expect(github.requestedTrees).toEqual(
      order.map(([dir, recursive]) => ({ sha: github.treeSha(dir), recursive })),
    );
    expect(findTreeBlob(result, TRUNCATED_ONLY_PATH)).toEqual({ kind: "absent" });
  });

  test("stops after two requests when the root already exceeds the bound", async () => {
    const github = start(REPO, { "nemar_metadata.json": "{}", ...wideTree(250) });
    github.recursiveTruncations.add(github.treeSha());
    const result = await readTree();
    expect(result).toMatchObject({ status: "unchecked", reason: "walk-bound", treeRequests: 2 });
    expect(github.requestedTrees).toHaveLength(2);
    expect(() => requireCompleteTree(result)).toThrow(TreeUncheckedError);
    expect(findTreeBlob(result, "nemar_metadata.json")).toMatchObject({
      kind: "found",
      entry: { path: "nemar_metadata.json" },
    });
    expect(findTreeBlob(result, TRUNCATED_ONLY_PATH)).toEqual({
      kind: "unknown",
      reason: "walk-bound",
    });
    expect(findTreeBlob(result, ".nemar/metadata.json", "nemar_metadata.json")).toEqual({
      kind: "unknown",
      reason: "walk-bound",
    });
  });

  test("can complete in exactly 200 tree requests", async () => {
    const github = start(REPO, wideTree(198));
    github.recursiveTruncations.add(github.treeSha());
    const result = await readTree();
    expect(TREE_WALK_MAX_REQUESTS).toBe(200);
    expect(result).toMatchObject({ status: "complete", treeRequests: 200 });
    expect(requireCompleteTree(result)).toHaveLength(198);
    expect(github.requestedTrees).toHaveLength(200);
  });

  test("stops when a truncated subtree adds a request beyond the known budget", async () => {
    const github = start(REPO, wideTree(198));
    github.recursiveTruncations.add(github.treeSha());
    github.recursiveTruncations.add(github.treeSha("dir-0"));
    expect(await readTree()).toMatchObject({
      status: "unchecked",
      reason: "walk-bound",
      treeRequests: 3,
    });
    expect(github.requestedTrees).toHaveLength(3);
  });

  test("stops when a queued subtree reveals more requests than remain", async () => {
    const github = start(REPO, { ...wideTree(150), "dir-0": wideTree(60) });
    github.recursiveTruncations.add(github.treeSha());
    github.recursiveTruncations.add(github.treeSha("dir-0"));
    const result = await readTree();
    expect(result).toMatchObject({ status: "unchecked", reason: "walk-bound", treeRequests: 153 });
    expect(github.requestedTrees).toHaveLength(153);
  });

  test("cannot read a truncated non-recursive listing", async () => {
    const github = start(REPO, { "root.txt": "a" });
    github.recursiveTruncations.add(github.treeSha());
    github.rootTruncations.add(github.treeSha());
    const result = await readTree();
    expect(result).toEqual({
      status: "unchecked",
      repo: REPO,
      ref: "main",
      reason: "listing-truncated",
      read: [],
      treeRequests: 2,
    });
    expect(findTreeBlob(result, "root.txt")).toEqual({
      kind: "unknown",
      reason: "listing-truncated",
    });
  });
});
