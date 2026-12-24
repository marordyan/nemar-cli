/**
 * The few GitHub endpoints that read and write a branch, over real bare repositories (#3322): what the
 * Worker commits through them is a commit a real git, and a real git-annex, then clones.
 *
 * `<origins>/<repo>.git` is the repository. It answers a ref, a branch, a file at a commit, and the three
 * writes of a commit (a tree from a base tree and file contents, a commit, a ref that moves only forward,
 * 422 "Update is not a fast forward" otherwise). Anything else is null, for the caller to answer.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";

export interface GithubGitStandin {
  answer(req: Request): Promise<Response | null>;
  /** Run just before the next move of a ref is handled: a push that lands first. */
  beforeNextRefMove(fn: () => void | Promise<void>): void;
  /** `METHOD path` of every request it answered. */
  readonly log: string[];
}

export function githubOver(origins: string): GithubGitStandin {
  const log: string[] = [];
  let beforeMove: (() => void | Promise<void>) | null = null;

  const git = (
    repo: string,
    args: string[],
    opts: { stdin?: string; index?: string } = {},
  ): { ok: boolean; out: string } => {
    const r = Bun.spawnSync(["git", "--git-dir", join(origins, `${repo}.git`), ...args], {
      stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      env: {
        PATH: process.env.PATH,
        HOME: origins,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "nemarAdmin",
        GIT_AUTHOR_EMAIL: "nemarAdmin@example.org",
        GIT_COMMITTER_NAME: "nemarAdmin",
        GIT_COMMITTER_EMAIL: "nemarAdmin@example.org",
        ...(opts.index ? { GIT_INDEX_FILE: opts.index } : {}),
      },
    });
    return { ok: r.exitCode === 0, out: r.stdout.toString() };
  };
  const must = (...args: Parameters<typeof git>): string => {
    const r = git(...args);
    if (!r.ok) throw new Error(`git ${args[1].join(" ")} failed`);
    return r.out.trim();
  };
  const missing = () => Response.json({ message: "Not Found" }, { status: 404 });

  return {
    log,
    beforeNextRefMove(fn) {
      beforeMove = fn;
    },
    async answer(req) {
      const url = new URL(req.url);
      const found = /^\/repos\/nemarDatasets\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
      if (!found) return null;
      const [, repo, rest = ""] = found as unknown as [string, string, string | undefined];
      const said = (response: Response) => {
        log.push(`${req.method} /${rest}`);
        return response;
      };
      const tip = (branch: string) =>
        git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);

      const ref = /^git\/ref\/heads\/(.+)$/.exec(rest)?.[1];
      if (req.method === "GET" && ref) {
        const at = tip(ref);
        return said(
          at.ok
            ? Response.json({ ref, object: { sha: at.out.trim(), type: "commit" } })
            : missing(),
        );
      }
      const branch = /^branches\/(.+)$/.exec(rest)?.[1];
      if (req.method === "GET" && branch) {
        const at = tip(branch);
        if (!at.ok) return said(missing());
        const sha = at.out.trim();
        const tree = must(repo, ["rev-parse", `${sha}^{tree}`]);
        return said(
          Response.json({ name: branch, commit: { sha, commit: { tree: { sha: tree } } } }),
        );
      }
      const file = /^contents\/(.+)$/.exec(rest)?.[1];
      if (req.method === "GET" && file) {
        const shown = git(repo, ["show", `${url.searchParams.get("ref") ?? "main"}:${file}`]);
        return said(
          shown.ok
            ? Response.json({
                encoding: "base64",
                content: Buffer.from(shown.out).toString("base64"),
              })
            : missing(),
        );
      }
      if (req.method === "POST" && rest === "git/trees") {
        const { base_tree, tree } = (await req.json()) as {
          base_tree: string;
          tree: Array<{ path: string; mode: string; content: string }>;
        };
        const index = join(origins, `index-${crypto.randomUUID()}`);
        must(repo, ["read-tree", base_tree], { index });
        for (const entry of tree) {
          const blob = must(repo, ["hash-object", "-w", "--stdin"], { stdin: entry.content });
          must(
            repo,
            ["update-index", "--add", "--cacheinfo", `${entry.mode},${blob},${entry.path}`],
            { index },
          );
        }
        const sha = must(repo, ["write-tree"], { index });
        rmSync(index, { force: true });
        return said(Response.json({ sha }, { status: 201 }));
      }
      if (req.method === "POST" && rest === "git/commits") {
        const { message, tree, parents } = (await req.json()) as {
          message: string;
          tree: string;
          parents: string[];
        };
        const sha = must(repo, [
          "commit-tree",
          tree,
          ...parents.flatMap((p) => ["-p", p]),
          "-m",
          message,
        ]);
        return said(Response.json({ sha }, { status: 201 }));
      }
      const moved = /^git\/refs\/heads\/(.+)$/.exec(rest)?.[1];
      if (req.method === "PATCH" && moved) {
        const { sha } = (await req.json()) as { sha: string };
        const first = beforeMove;
        beforeMove = null;
        await first?.();
        const now = must(repo, ["rev-parse", `refs/heads/${moved}`]);
        if (!git(repo, ["merge-base", "--is-ancestor", now, sha]).ok) {
          return said(Response.json({ message: "Update is not a fast forward" }, { status: 422 }));
        }
        must(repo, ["update-ref", `refs/heads/${moved}`, sha]);
        return said(Response.json({ ref: moved, object: { sha } }));
      }
      return null;
    },
  };
}
