import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  type FakeGithubHandlers,
  json,
  startFakeGithub,
} from "../../../test/helpers/fetch-counter";
import type { TreeEntry } from "../../src/services/github/contents";

export const TRUNCATED_ONLY_PATH = "only-in-the-truncated-listing.txt";

export type RepositoryFiles = {
  [name: string]: string | RepositoryFiles;
};

type GitEntry = TreeEntry | (Omit<TreeEntry, "type"> & { type: "commit" });

function shaFor(kind: string, path: string): string {
  return createHash("sha1").update(`${kind}:${path}`).digest("hex");
}

export function githubTreeStandin(
  repo: string,
  files: RepositoryFiles,
  options: {
    refs?: string[];
    handlers?: FakeGithubHandlers;
    submodule?: string;
  } = {},
) {
  const prefix = `/repos/nemarDatasets/${repo}`;
  const recursiveTruncations = new Set<string>();
  const rootTruncations = new Set<string>();
  const requestedTrees: { sha: string; recursive: boolean }[] = [];
  const treeSha = (path = "") => shaFor("tree", path);
  const handlers: FakeGithubHandlers = {};
  const commitSha = shaFor("commit", repo);

  for (const ref of new Set([...(options.refs ?? ["main"]), commitSha])) {
    handlers[`GET ${prefix}/commits/${ref}`] = () =>
      json(200, { sha: commitSha, commit: { tree: { sha: treeSha() } } });
  }

  function installTree(dir: string, children: RepositoryFiles): GitEntry[] {
    const entries: GitEntry[] = [];
    const recursiveEntries: GitEntry[] = [];
    for (const [name, value] of Object.entries(children)) {
      const path = dir ? `${dir}/${name}` : name;
      if (typeof value === "string") {
        const sha = shaFor("blob", path);
        const blob = { content: Buffer.from(value).toString("base64"), encoding: "base64" };
        const entry: TreeEntry = {
          path: name,
          sha,
          mode: "100644",
          type: "blob",
          size: Buffer.byteLength(value),
        };
        entries.push(entry);
        recursiveEntries.push(entry);
        handlers[`GET ${prefix}/git/blobs/${sha}`] = () => json(200, blob);
        handlers[`GET ${prefix}/contents/${path}`] = () => json(200, { ...blob, sha });
        for (const ref of options.refs ?? ["main"]) {
          const encodedPath = path.split("/").map(encodeURIComponent).join("/");
          handlers[`HEAD /__raw/nemarDatasets/${repo}/${ref}/${encodedPath}`] = () =>
            new Response(null, { status: 200 });
        }
      } else {
        const entry: TreeEntry = { path: name, sha: treeSha(path), mode: "040000", type: "tree" };
        entries.push(entry);
        recursiveEntries.push(entry);
        for (const descendant of installTree(path, value)) {
          recursiveEntries.push({ ...descendant, path: `${name}/${descendant.path}` });
        }
      }
    }
    if (!dir && options.submodule) {
      const entry = {
        path: options.submodule,
        sha: shaFor("submodule", options.submodule),
        mode: "160000",
        type: "commit",
      } as const;
      entries.push(entry);
      recursiveEntries.push(entry);
    }
    const sha = treeSha(dir);
    handlers[`GET ${prefix}/git/trees/${sha}`] = (request) => {
      const recursive = new URL(request.url).searchParams.has("recursive");
      requestedTrees.push({ sha, recursive });
      const truncated = (recursive ? recursiveTruncations : rootTruncations).has(sha);
      const tree = recursive ? recursiveEntries : entries;
      return json(200, {
        sha,
        truncated,
        tree: truncated
          ? [
              ...tree.slice(0, 1),
              {
                path: TRUNCATED_ONLY_PATH,
                sha: shaFor("blob", TRUNCATED_ONLY_PATH),
                mode: "100644",
                type: "blob",
                size: 1,
              },
            ]
          : tree,
      });
    };
    return recursiveEntries;
  }

  installTree("", files);
  const server = startFakeGithub({ ...handlers, ...options.handlers });
  return { ...server, treeSha, commitSha, recursiveTruncations, rootTruncations, requestedTrees };
}

export function wideTree(count: number): RepositoryFiles {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`dir-${index}`, { "file.txt": "content" }]),
  );
}

/** Route signed S3 requests to the fixture and refuse every unexpected network destination. */
export function useTreeStandin(github: ReturnType<typeof githubTreeStandin>) {
  const globals = globalThis as typeof globalThis & {
    NEMAR_GITHUB_API_URL?: string;
    NEMAR_EZID_API_URL?: string;
  };
  const previousGithub = globals.NEMAR_GITHUB_API_URL;
  const previousEzid = globals.NEMAR_EZID_API_URL;
  const originalFetch = globalThis.fetch;
  const origin = new URL(github.url).origin;
  const refused: string[] = [];
  globals.NEMAR_GITHUB_API_URL = origin;
  globals.NEMAR_EZID_API_URL = origin;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === origin) return originalFetch(request);
    if (url.hostname === "tree-test-bucket.s3.us-east-2.amazonaws.com") {
      return originalFetch(new Request(`${origin}/__s3${url.pathname}${url.search}`, request));
    }
    if (request.method === "HEAD" && url.hostname === "raw.githubusercontent.com") {
      return originalFetch(new Request(`${origin}/__raw${url.pathname}`, request));
    }
    refused.push(url.href);
    throw new Error(`Unexpected outbound request to ${url.href}`);
  }) as typeof fetch;

  return {
    refused,
    restore() {
      globalThis.fetch = originalFetch;
      globals.NEMAR_GITHUB_API_URL = previousGithub;
      globals.NEMAR_EZID_API_URL = previousEzid;
      github.stop();
    },
  };
}
