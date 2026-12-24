/**
 * NEMAR on this machine, for the end-to-end tests of the staged storage (ADR 0194): the real CLI in
 * subprocesses, the real Worker with the switch on, real git-annex, and local stand-ins for everything
 * outside.
 *
 * What is real: the CLI's entry point; the Worker's router with every migration applied; git-annex; git,
 * whose GitHub URLs resolve to bare local repositories. What stands in: S3 (which keeps real bytes) behind a
 * front that enforces the session policy each credential was minted with and the bucket policy for a
 * stranger; the GitHub API (its branches and commits over those same repositories) and the `gh` command;
 * and one canned HTTP answer for AWS STS, which has no endpoint override.
 *
 * So a request the narrowed session policy does not cover fails here as the policy says it must. What
 * Amazon answers is the canary's to show. The Worker's requests to any other host are answered 503 here.
 *
 * NOTHING A CHILD ASKS LEAVES THE MACHINE: a dataset's git-annex branch names the bucket's real public
 * address, and git-annex reads from it without credentials. So every child is given a proxy that is this
 * harness's own, which refuses and records what it is asked for (`escaped`); only 127.0.0.1 goes past it. A
 * test that reads public data points the remote's `publicurl` at the front.
 */

import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../../backend/src/index";
import { buildPublicAccessPolicy } from "../../backend/src/services/bucket-policy";
import { hashApiKey } from "../../backend/src/services/token";
import type { Bindings } from "../../backend/src/types/bindings";
import { freshDb, realD1 } from "../../backend/test/helpers/d1";
import { type S3Standin, startS3Standin } from "../scrub/helpers/s3-standin";
import { makeScratch, run } from "./annex-repo";
import { type GithubGitStandin, githubOver } from "./github-git-standin";
import { stripAnsi } from "./isolated-cli";
import { startRefusingProxy } from "./refusing-proxy";
import { type S3PolicyFront, startS3PolicyFront } from "./s3-policy-front";

const REPO_ROOT = join(import.meta.dir, "..", "..");
export const BUCKET = "nemar";
export const REGION = "us-east-2";
const WORKER_KEY_ID = "AKIASTANDINWORKER001";
const KEY = "prepub-cli-key-0123456789abcdef0123456789abcdef0123";

export interface Ran {
  exitCode: number;
  output: string;
}

export interface LocalNemar {
  db: Database;
  s3: S3Standin;
  front: S3PolicyFront;
  /** The bare repositories GitHub's URLs resolve to: `<origins>/<id>.git`. */
  origins: string;
  github: GithubGitStandin;
  scratch: ReturnType<typeof makeScratch>;
  /** The id of the one user, `prepub-cli`. */
  userId: number;
  /** A config directory signed in to the local Worker as that user. */
  account(name: string, sandboxCompleted: boolean): string;
  /** A config directory that knows the local Worker and is signed in to nothing. */
  signedOut(): string;
  spawned(cmd: string[], cwd: string, extra?: Record<string, string>): Promise<Ran>;
  nemar(cwd: string, args: string[], extra?: Record<string, string>): Promise<Ran>;
  /** git, which must succeed; its output. */
  git(cwd: string, ...args: string[]): Promise<string>;
  /** What a child asked of a host that is not this machine; it was refused. */
  escaped: string[];
  /** Every object key in the bucket. */
  keys(): string[];
  /** A request with no credentials, as a stranger makes it. */
  stranger(key: string): Promise<Response>;
  stop(): Promise<void>;
}

/** `bindings` are added to the Worker's own. */
export async function startLocalNemar(
  prefix: string,
  bindings: Partial<Bindings> = {},
): Promise<LocalNemar> {
  const scratch = makeScratch(prefix);
  const realFetch = globalThis.fetch;
  const background: Promise<unknown>[] = [];
  const db = freshDb();
  const { id } = db
    .query(
      `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, service_access, sandbox_completed)
       VALUES ('prepub-cli', 'prepub-cli@example.org', 'x', 'prepub-gh', 'approved', 'member', 1, 1, 1) RETURNING id`,
    )
    .get() as { id: number };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    id,
    await hashApiKey(KEY),
    KEY.slice(0, 8),
  );
  const s3 = startS3Standin({ region: REGION, modelChecksums: true });
  const front = startS3PolicyFront({
    bucket: BUCKET,
    upstream: s3.url,
    workerKeyId: WORKER_KEY_ID,
  });
  front.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));

  const origins = join(scratch.root, "origins");
  mkdirSync(origins);
  const git = githubOver(origins);
  const github = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const known = await git.answer(req);
      if (known) return known;
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/orgs/nemarDatasets/repos") {
        const { name } = (await req.json()) as { name: string };
        await run(["git", "init", "-q", "--bare", "-b", "main", join(origins, `${name}.git`)]);
        return Response.json(
          {
            name,
            full_name: `nemarDatasets/${name}`,
            html_url: `https://github.com/nemarDatasets/${name}`,
            ssh_url: `git@github.com:nemarDatasets/${name}.git`,
            private: true,
          },
          { status: 201 },
        );
      }
      return Response.json(
        { default_branch: "main", private: true },
        { status: req.method === "GET" ? 200 : 201 },
      );
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    if (!/^sts\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) {
      return new Response("not stood in", { status: 503 });
    }
    const keyId = front.session(url.searchParams.get("Policy") ?? "");
    const expires = new Date(Date.now() + 2 * 3600_000).toISOString();
    return new Response(
      `<Credentials><AccessKeyId>${keyId}</AccessKeyId><SecretAccessKey>dummy</SecretAccessKey><SessionToken>dummy-session</SessionToken><Expiration>${expires}</Expiration></Credentials>`,
    );
  }) as typeof fetch;
  const api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/notices") return Response.json({ notices: [] });
      return worker.fetch(
        new Request(`https://api.nemar.org${url.pathname}${url.search}`, req),
        env(),
        {
          waitUntil: (p: Promise<unknown>) => background.push(p.catch(() => {})),
          passThroughOnException: () => {},
        } as unknown as ExecutionContext,
      );
    },
  });

  function env(): Bindings {
    return {
      DB: realD1(db),
      ENVIRONMENT: "test",
      SANDBOX_ID_FLOOR: "90001",
      PREPUBLISH_DEPOSITS_ENABLED: "1",
      S3_BUCKET: BUCKET,
      AWS_REGION: REGION,
      AWS_ACCESS_KEY_ID: WORKER_KEY_ID,
      AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
      S3_ENDPOINT_URL: front.bucketUrl,
      GITHUB_ADMIN_PAT: "ghp_standin_only_never_real",
      ...bindings,
    } as Bindings;
  }

  function account(name: string, sandboxCompleted: boolean): string {
    const dir = join(scratch.root, name);
    mkdirSync(dir);
    const uploader = {
      apiKey: KEY,
      apiUrl: `http://127.0.0.1:${api.port}`,
      username: "prepub-cli",
      email: "prepub-cli@example.org",
      githubUsername: "prepub-gh",
      sandboxCompleted,
    };
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ activeAccount: "uploader", accounts: { uploader } }),
    );
    return dir;
  }

  const configDir = account("config", true);

  const proxy = startRefusingProxy();

  // Ahead of the system's own on PATH: `gh` answers what the CLI asks it, `ssh` refuses so that no
  // check leaves the machine, and `aws` and `deno` only say they are there. Outside the scratch tree,
  // whose cleanup follows links with chmod.
  const tools = mkdtempSync(join(tmpdir(), "nemar-prepublish-tools-"));
  const shim = (name: string, body: string) => {
    writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tools, name), 0o755);
  };
  shim(
    "gh",
    'case "$*" in\n  "auth token"*) echo gho_standin ;;\n  "api user --jq .login") echo prepub-gh ;;\n  "api /user/repository_invitations") echo "[]" ;;\n  *) exit 0 ;;\nesac',
  );
  shim("ssh", "exit 255");
  shim("aws", 'echo "aws-cli/2.0.0"');
  shim("deno", 'echo "deno 2.0.0"');
  for (const tool of ["git", "git-annex", "bun"]) {
    symlinkSync(Bun.which(tool) as string, join(tools, tool));
  }

  const cliEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${tools}:/usr/bin:/bin`,
    HOME: scratch.root,
    TMPDIR: scratch.root,
    NEMAR_CONFIG_DIR: configDir,
    NEMAR_NO_UPDATE_CHECK: "1",
    NEMAR_NO_BROWSER: "1",
    NEMAR_TEST_S3_ENDPOINT: front.url,
    NO_COLOR: "1",
    ...proxy.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: `url.${origins}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/nemarDatasets/",
    GIT_CONFIG_KEY_1: "annex.security.allowed-ip-addresses",
    // "all", because git-annex uses no proxy while this is a list, and the proxy is the fence.
    GIT_CONFIG_VALUE_1: "all",
    GIT_CONFIG_KEY_2: "user.name",
    GIT_CONFIG_VALUE_2: "Prepublish Test",
    GIT_CONFIG_KEY_3: "user.email",
    GIT_CONFIG_VALUE_3: "prepub-cli@example.org",
    ...extra,
  });

  async function spawned(
    cmd: string[],
    cwd: string,
    extra?: Record<string, string>,
  ): Promise<{ exitCode: number; output: string }> {
    const proc = Bun.spawn({
      cmd,
      cwd,
      env: cliEnv(extra),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: stripAnsi(`${stdout}\n${stderr}`) };
  }

  return {
    db,
    s3,
    front,
    origins,
    github: git,
    scratch,
    userId: id,
    escaped: proxy.escaped,
    account,
    signedOut() {
      const dir = account(`signed-out-${crypto.randomUUID()}`, true);
      const accounts = { nobody: { apiUrl: `http://127.0.0.1:${api.port}` } };
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ activeAccount: "nobody", accounts }),
      );
      return dir;
    },
    spawned,
    nemar: (cwd, args, extra) =>
      spawned([process.execPath, "run", join(REPO_ROOT, "src/index.ts"), ...args], cwd, extra),
    async git(cwd, ...args) {
      const r = await spawned(["git", ...args], cwd);
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
      return r.output.trim();
    },
    keys: () => s3.keys(BUCKET, ""),
    stranger: (key) => realFetch(`${front.bucketUrl}/${key}`),
    async stop() {
      await Promise.all(background);
      globalThis.fetch = realFetch;
      (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
      api.stop(true);
      proxy.stop();
      github.stop(true);
      front.stop();
      s3.stop();
      db.close(false);
      rmSync(tools, { recursive: true, force: true });
      scratch.cleanup();
    },
  };
}
