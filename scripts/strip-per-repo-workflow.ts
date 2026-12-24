#!/usr/bin/env bun
/**
 * Legacy mode is an idempotent single-workflow sweep with concurrency 5.
 * Without IDs it uses the public NEMAR catalog. Use --dry-run to preview.
 *   bun run scripts/strip-per-repo-workflow.ts --workflow version-doi.yml --dry-run
 *
 * Shim mode follows "Dataset repositories run no Actions jobs; the App
 * webhook dispatches every check". Enable CENTRAL_CHECK_DISPATCH in production
 * before applying. The first commit must receive the App's validation check.
 * It processes visible repositories in name order, excluding dev-owned
 * repositories and the shared fixture under that central dispatch policy.
 * Archived repositories are skipped. Commits are paced at 30 per hour
 * by default. It removes recognized shims in one main-branch
 * commit and disables Actions. Other workflows stay in the tree and go inert.
 * An open bot re-pull PR defers the git changes. Actions are disabled there too.
 * Dry run is the default. Resume past the last completed ID with --start-after.
 *   bun run scripts/strip-per-repo-workflow.ts --shims --limit 30
 *   bun run scripts/strip-per-repo-workflow.ts --shims --apply --start-after nm000132
 *
 * Auth: uses `gh auth token`. The operator needs repository write access
 * (including workflows) and admin access to disable Actions in shim mode.
 */

import { parse } from "yaml";
import { z } from "zod";
import { centralCheckDispatchOn } from "../backend/src/services/central-check-dispatch";
import { isDevOwnedDatasetId, isValidDatasetId } from "../backend/src/services/datasetId";
import { BIDS_CHECK_NAME } from "../shared/dataset-checks";
import { NEMAR_APP_BOT_LOGIN, NEMAR_APP_ID } from "../shared/nemar-app";

const DEFAULT_WORKFLOW = "llm-enrichment.yml";
const ORG = "nemarDatasets";
const CONCURRENCY = 5;
const API_BASE = "https://api.nemar.org";
const CATALOG_PAGE_SIZE = 200;
const CATALOG_MAX_PAGES = 100;
const GITHUB_API_BASE = "https://api.github.com";
const SHIM_EVENTS = {
  "bids-validation.yml": "run-bids-validation",
  "version-check.yml": "run-version-check",
  "pr-merge.yml": "run-pr-merge",
} as const;
const WORKFLOW_DIR = ".github/workflows";
const MAIN_REF = "heads/main";
const CANARY_TIMEOUT_MS = 15 * 60_000;
const CANARY_POLL_MS = 15_000;

/** Map a centralized-workflow basename to its sub-issue number, so the
 *  commit message anchors back to the PR that justified the removal.
 *  New phases append their entry here as they centralize. */
const WORKFLOW_ISSUE_MAP: Record<string, string> = {
  "llm-enrichment.yml": "602",
  "version-doi.yml": "606",
  "generate-archive.yml": "608",
};

interface Args {
  dryRun: boolean;
  apply: boolean;
  shims: boolean;
  perHour?: number;
  limit?: number;
  startAfter?: string;
  workflow: string;
  issue: string | null;
  datasets: string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    dryRun: false,
    apply: false,
    shims: false,
    workflow: DEFAULT_WORKFLOW,
    issue: null,
    datasets: [],
  };
  let customWorkflow = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run" || a === "-n") args.dryRun = true;
    else if (a === "--apply") args.apply = true;
    else if (a === "--shims") args.shims = true;
    else if (a === "--start-after") {
      const id = argv[++i] ?? "";
      if (!isValidDatasetId(id)) throw new Error("--start-after requires a valid dataset ID");
      args.startAfter = id;
    } else if (a === "--per-hour" || a === "--limit") {
      const value = argv[++i] ?? "";
      const number = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
        throw new Error(`${a} requires a positive integer`);
      }
      if (a === "--per-hour") args.perHour = number;
      else args.limit = number;
    } else if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    } else if (a === "--workflow") {
      const v = argv[++i];
      if (!v) {
        console.error("--workflow requires a value");
        process.exit(1);
      }
      // Accept either a basename ("version-doi.yml") or a full
      // .github/workflows/<name> path; normalize to basename.
      args.workflow = v.replace(/^\.github\/workflows\//, "");
      customWorkflow = true;
    } else if (a === "--issue") {
      const v = argv[++i];
      if (!v) {
        console.error("--issue requires a value");
        process.exit(1);
      }
      args.issue = v;
    } else if (a.startsWith("-")) {
      console.error(`Unknown flag: ${a}`);
      printHelp();
      process.exit(1);
    } else {
      args.datasets.push(a);
    }
  }
  if (args.shims) {
    if (customWorkflow || args.issue) throw new Error("--shims replaces --workflow and --issue");
    if (args.apply && args.dryRun) throw new Error("Choose either --apply or --dry-run");
    if (args.datasets.some((id) => !isValidDatasetId(id))) throw new Error("Invalid dataset ID");
    args.dryRun = !args.apply;
  } else if (
    args.apply ||
    args.perHour !== undefined ||
    args.limit !== undefined ||
    args.startAfter
  ) {
    throw new Error("--apply, --per-hour, --limit and --start-after require --shims");
  }
  if (!args.issue) {
    args.issue = WORKFLOW_ISSUE_MAP[args.workflow] ?? null;
  }
  return args;
}

function printHelp(): void {
  console.log(`Usage: strip-per-repo-workflow.ts [--workflow <basename>] [--dry-run] [--issue <N>] [dataset-id ...]
       strip-per-repo-workflow.ts --shims [--dry-run | --apply] [--per-hour <N>] [--limit <N>] [--start-after <id>] [dataset-id ...]

Legacy mode: idempotent single-workflow removal, concurrency 5.
Uses the public NEMAR catalog when no IDs are given.
  --workflow <name>   Basename or .github/workflows/<name> (default: llm-enrichment.yml).
  --issue <N>         Sub-issue number for the commit message anchor.
                      Defaults to the phase appropriate for the workflow.

Shim mode: sequential, dry run by default. Uses repositories visible to the
GitHub token when no IDs are given. The central dispatch policy excludes
dev-owned repositories and the shared fixture. Archived repositories are skipped.
Recognized shims are removed in one commit. Open bot re-pull PRs defer removal.
Actions are disabled even on deferred repositories, making retained workflows inert.
Enable CENTRAL_CHECK_DISPATCH in production before applying. The first commit
must receive the App's ${BIDS_CHECK_NAME} check within 15 minutes.
  --apply             Perform the shim cutover.
  --per-hour <N>      Pace commits (default 30 per hour).
  --limit <N>         Cap processed repositories, excluding skips.
  --start-after <id>  Resume with names greater than the last completed ID.

Both modes:
  --dry-run, -n       Preview without writes.`);
}

async function ghToken(): Promise<string> {
  // Operator-driven script; we rely on the same token they use for `gh`.
  // Reading the token via the CLI keeps the script free of explicit env
  // var contracts and surfaces any auth misconfig immediately.
  //
  // Check the exit code (not just the trimmed stdout) so an env where
  // `gh` is missing from PATH, or where the user isn't logged in, fails
  // loud with a useful stderr-derived message instead of proceeding to
  // 401 every API call. Code-review #605 fix.
  const proc = Bun.spawn(["gh", "auth", "token"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const token = out.trim();
  if (code !== 0 || !token) {
    const stderr = err.trim() || "(empty stderr)";
    throw new Error(
      `gh auth token failed (exit ${code}): ${stderr}. Run \`gh auth login\` and retry, or set the token in your shell.`,
    );
  }
  return token;
}

export async function listAllDatasetIds(
  apiBase = API_BASE,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  // Pull from the NEMAR list endpoint rather than enumerating GitHub
  // repos directly so we only touch repos D1 knows about — orphaned repos
  // on the org (test scratches, archives) are intentionally skipped.
  const ids: string[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let totalCount: number | undefined;

  for (let page = 0; page < CATALOG_MAX_PAGES; page += 1) {
    const url = `${apiBase}/datasets?limit=${CATALOG_PAGE_SIZE}&offset=${offset}`;
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`GET ${url} returned HTTP ${res.status}`);
    }

    const body = (await res.json().catch((cause: unknown) => {
      throw new Error(`GET ${url} returned invalid JSON (HTTP ${res.status})`, { cause });
    })) as {
      datasets?: Array<{ dataset_id?: unknown }>;
      total_count?: unknown;
      fallback?: unknown;
    };
    if (body.fallback === true) {
      throw new Error("catalog listing unavailable: server returned a fallback page; rerun");
    }
    const reportedTotal = body.total_count;
    if (
      typeof reportedTotal !== "number" ||
      !Number.isFinite(reportedTotal) ||
      !Number.isInteger(reportedTotal) ||
      reportedTotal < 0
    ) {
      throw new Error(`catalog listing short: read ${offset} of ${String(reportedTotal)} datasets`);
    }
    if (totalCount === undefined) {
      totalCount = reportedTotal;
    } else if (reportedTotal !== totalCount) {
      throw new Error(
        `catalog changed while listing: total_count ${totalCount} then ${reportedTotal}; rerun`,
      );
    }

    const datasets = Array.isArray(body.datasets) ? body.datasets : [];
    if (datasets.length === 0) {
      if (offset < totalCount) {
        throw new Error(`catalog listing short: read ${offset} of ${totalCount} datasets`);
      }
      return ids;
    }

    for (const { dataset_id: id } of datasets) {
      if (typeof id !== "string") continue;
      if (seen.has(id)) {
        throw new Error(`catalog order shifted while listing (duplicate ${id}); rerun`);
      }
      seen.add(id);
      if (/^(nm|on|xx)\d{6}$/.test(id)) ids.push(id);
    }

    // Filtered ids still occupy rows in the catalog.
    offset += datasets.length;
    if (offset > totalCount) {
      throw new Error(
        `catalog changed while listing: read ${offset} rows for total_count ${totalCount}; rerun`,
      );
    }
    // If COUNT fails, the route may report a full page's length as total_count.
    if (offset === totalCount && datasets.length < CATALOG_PAGE_SIZE) return ids;
  }

  throw new Error(`catalog listing did not end after ${CATALOG_MAX_PAGES} pages`);
}

interface ContentsResponse {
  sha?: string;
  type?: string;
}

async function getFileSha(repo: string, targetPath: string, token: string): Promise<string | null> {
  const res = await fetch(`https://api.github.com/repos/${ORG}/${repo}/contents/${targetPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "nemar-strip-script",
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GET contents for ${repo} returned HTTP ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as ContentsResponse;
  if (body.type !== "file" || !body.sha) {
    throw new Error(`GET contents for ${repo} did not return a file SHA`);
  }
  return body.sha;
}

async function deleteFile(
  repo: string,
  targetPath: string,
  sha: string,
  commitMessage: string,
  token: string,
): Promise<void> {
  const res = await fetch(`https://api.github.com/repos/${ORG}/${repo}/contents/${targetPath}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "nemar-strip-script",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: commitMessage,
      sha,
      // No `branch` field: GitHub deletes from the default branch, which
      // is `main` for every dataset repo by convention. If a repo's
      // default branch is something else (legacy `master`, etc.), the
      // delete still lands on whatever the default points at, which is
      // the correct behavior — that's the branch the legacy workflow
      // would have been firing from.
      author: { name: "nemar-bot", email: "nemar-bot@users.noreply.github.com" },
      committer: { name: "nemar-bot", email: "nemar-bot@users.noreply.github.com" },
    }),
  });
  if (!res.ok) {
    throw new Error(`DELETE for ${repo} returned HTTP ${res.status}: ${await res.text()}`);
  }
}

interface RepoResult {
  repo: string;
  status: "deleted" | "absent" | "skipped" | "error";
  message?: string;
}

async function processRepo(
  repo: string,
  targetPath: string,
  commitMessage: string,
  token: string,
  dryRun: boolean,
): Promise<RepoResult> {
  try {
    const sha = await getFileSha(repo, targetPath, token);
    if (sha === null) {
      return { repo, status: "absent" };
    }
    if (dryRun) {
      return { repo, status: "skipped", message: `would DELETE sha=${sha.slice(0, 7)}` };
    }
    await deleteFile(repo, targetPath, sha, commitMessage, token);
    return { repo, status: "deleted", message: `removed sha=${sha.slice(0, 7)}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { repo, status: "error", message: msg };
  }
}

async function runPool<T>(
  items: T[],
  worker: (it: T) => Promise<RepoResult>,
  concurrency: number,
): Promise<RepoResult[]> {
  const results: RepoResult[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const result = await worker(items[idx]);
      results.push(result);
      // Stream progress as work happens so an operator can ^C with a sense
      // of how much was already applied.
      const marker =
        result.status === "deleted"
          ? "[del]"
          : result.status === "absent"
            ? "[skp]"
            : result.status === "skipped"
              ? "[dry]"
              : "[ERR]";
      const detail = result.message ? `  ${result.message}` : "";
      console.log(`${marker} ${result.repo}${detail}`);
    }
  });
  await Promise.all(workers);
  return results;
}

const workflowShape = z.object({
  jobs: z.custom<Record<string, unknown>>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
});
const stepShape = z.object({ uses: z.unknown().optional(), run: z.unknown().optional() });
const jobShape = z.object({
  steps: z.array(stepShape),
});

function isShimFile(file: string): file is keyof typeof SHIM_EVENTS {
  return Object.hasOwn(SHIM_EVENTS, file);
}

function isDispatchShim(file: keyof typeof SHIM_EVENTS, content: string): boolean {
  let yaml: unknown;
  try {
    yaml = parse(content);
  } catch {
    return false;
  }
  const workflow = workflowShape.safeParse(yaml);
  if (!workflow.success) return false;
  const { jobs } = workflow.data;
  const dispatchId = file === "pr-merge.yml" ? "dispatch-release" : "dispatch";
  if (
    Object.keys(jobs).some(
      (id) => id !== dispatchId && !(file === "pr-merge.yml" && id === "cleanup-staging"),
    )
  )
    return false;

  const dispatch = jobShape.safeParse(jobs[dispatchId]);
  if (!dispatch.success || dispatch.data.steps.length !== 2) return false;
  const [token, command] = dispatch.data.steps;
  if (
    typeof token.uses !== "string" ||
    !/^actions\/create-github-app-token@[^\s]+$/.test(token.uses) ||
    token.run !== undefined ||
    command.uses !== undefined ||
    typeof command.run !== "string"
  )
    return false;

  // The deployed shims use gh api with an event_type form field (implicit POST).
  const dispatches = command.run
    .replace(/\\\r?\n[ \t]*/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) =>
      /^gh api[ \t]+(?:"repos\/nemarDatasets\/\.github\/dispatches"|'repos\/nemarDatasets\/\.github\/dispatches'|repos\/nemarDatasets\/\.github\/dispatches)(?:[ \t]|$)/.test(
        line,
      ),
    );
  if (dispatches.length !== 1) return false;
  const event = dispatches[0].match(
    /^gh api[ \t]+\S+[ \t]+-f[ \t]+event_type=([\w-]+)(?:[ \t]+-f[ \t]+"client_payload\[\w+\]=[^"]*")*$/,
  )?.[1];
  if (event !== SHIM_EVENTS[file]) return false;

  if (!Object.hasOwn(jobs, "cleanup-staging")) return true;
  const cleanup = jobShape.safeParse(jobs["cleanup-staging"]);
  if (!cleanup.success || cleanup.data.steps.length !== 1) return false;
  const [step] = cleanup.data.steps;
  if (step.uses !== undefined || typeof step.run !== "string") return false;
  const lines = step.run
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  return (
    lines.length > 0 &&
    lines.every((line) =>
      /^aws s3 rm --recursive "s3:\/\/nemar\/staging\/[^"]*" 2>\/dev\/null \|\| true$/.test(line),
    )
  );
}

function assertGitHubOk(response: Response): void {
  if (!response.ok) throw new Error(`GitHub ${response.url}: HTTP ${response.status}`);
}

async function githubJson<T>(response: Response): Promise<T> {
  assertGitHubOk(response);
  return (await response.json()) as T;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

interface SweepOptions {
  token: string;
  githubBase?: string;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  canaryTimeoutMs?: number;
}

type RequestGitHub = (
  path: string,
  method?: string,
  body?: object,
  deadline?: number,
) => Promise<Response>;
type SweepStatus = "swept" | "preview" | "done" | "deferred" | "refused" | "errored" | "skipped";

class RateLimitStop extends Error {}
class CanaryTimeout extends Error {}

function canaryTimeout(): CanaryTimeout {
  return new CanaryTimeout(
    "central dispatch did not answer; is CENTRAL_CHECK_DISPATCH on in production?",
  );
}

async function sweepRepo(
  repo: string,
  request: RequestGitHub,
  options: {
    dryRun: boolean;
    log: (line: string) => void;
    retain: (path: string, reason: string) => void;
    paceCommit: () => Promise<void>;
    committed: (sha: string) => void;
  },
): Promise<SweepStatus> {
  const { dryRun, log, retain, paceCommit, committed } = options;
  const api = `/repos/${ORG}/${repo}`;
  const permissions = `${api}/actions/permissions`;
  const { enabled } = await githubJson<{ enabled: boolean }>(await request(permissions));
  let repull: number | undefined;
  for (let page = 1; ; page++) {
    const suffix = page === 1 ? "" : `&page=${page}`;
    const pulls = await githubJson<Array<{ user: { login: string } | null; number: number }>>(
      await request(`${api}/pulls?state=open&base=main&per_page=100${suffix}`),
    );
    repull = pulls.find(({ user }) => user?.login === NEMAR_APP_BOT_LOGIN)?.number;
    if (repull !== undefined || pulls.length < 100) break;
  }
  const readHead = async () => {
    const response = await request(`${api}/git/ref/${MAIN_REF}`);
    if (response.status === 409 && /Git Repository is empty/i.test(await response.clone().text())) {
      return null;
    }
    return (await githubJson<{ object: { sha: string } }>(response)).object.sha;
  };
  const readTree = async (sha: string) => {
    const { tree, truncated } = await githubJson<{ tree: TreeEntry[]; truncated: boolean }>(
      await request(`${api}/git/trees/${sha}`),
    );
    if (truncated) throw new Error("incomplete Git tree");
    return tree;
  };
  const head = await readHead();
  const commit =
    head &&
    (await githubJson<{ tree: { sha: string } }>(await request(`${api}/git/commits/${head}`)));
  const root = commit ? await readTree(commit.tree.sha) : [];
  const github = root.find((entry) => entry.path === ".github" && entry.type === "tree");
  const directory =
    github &&
    (await readTree(github.sha)).find(
      (entry) => entry.path === "workflows" && entry.type === "tree",
    );
  const workflows = directory ? await readTree(directory.sha) : [];
  const deletions: Array<{ path: string; mode: string; type: string; sha: null }> = [];
  for (const entry of workflows) {
    const file = entry.path;
    const path = `${WORKFLOW_DIR}/${file}`;
    if (!isShimFile(file)) {
      if (entry.type !== "tree") retain(path, "inert once Actions is disabled");
      continue;
    }
    // Read the blob from the inspected tree. In particular, never follow a symlink.
    if (entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755")) {
      const blob = await githubJson<{ content: string; encoding: string }>(
        await request(`${api}/git/blobs/${entry.sha}`),
      );
      if (blob.encoding !== "base64") throw new Error(`unexpected blob encoding for ${path}`);
      if (isDispatchShim(file, Buffer.from(blob.content, "base64").toString("utf8"))) {
        if (repull !== undefined) retain(path, "re-pull deferred; inert once Actions is disabled");
        deletions.push({ path, mode: entry.mode, type: entry.type, sha: null });
        continue;
      }
    }
    retain(path, "not a shim; inert once Actions is disabled");
  }

  if (repull !== undefined) log(`${repo}: deferred: open re-pull PR #${repull}`);
  if (deletions.length === 0 && enabled === false) {
    log(`${repo}: done`);
    return repull === undefined ? "done" : "deferred";
  }

  if (dryRun) {
    if (repull === undefined) {
      for (const { path } of deletions) log(`${repo}: would remove ${path}`);
    }
    log(`${repo}: would disable Actions`);
    return repull === undefined ? "preview" : "deferred";
  }

  const refuse = () => {
    log(`${repo}: refused (head moved)`);
    return "refused" as const;
  };
  if (repull === undefined && head && commit && deletions.length > 0) {
    await paceCommit();
    if ((await readHead()) !== head) return refuse();
    const tree = await githubJson<{ sha: string }>(
      await request(`${api}/git/trees`, "POST", { base_tree: commit.tree.sha, tree: deletions }),
    );
    const next = await githubJson<{ sha: string }>(
      await request(`${api}/git/commits`, "POST", {
        message: "chore: remove central dispatch shims",
        parents: [head],
        tree: tree.sha,
      }),
    );
    // Recheck before publishing the commit. A concurrent advance after this
    // check is rejected by GitHub's non-forced ref update.
    if ((await readHead()) !== head) return refuse();
    const update = await request(`${api}/git/refs/${MAIN_REF}`, "PATCH", {
      sha: next.sha,
      force: false,
    });
    if (!update.ok && (update.status === 409 || update.status === 422)) {
      if (/(?:not a fast forward|non-fast-forward)/i.test(await update.clone().text()))
        return refuse();
      if ((await readHead()) !== head) return refuse();
    }
    assertGitHubOk(update);
    committed(next.sha);
  }
  if (repull === undefined) log(`${repo}: removed ${deletions.length}`);
  // Also finish a previous pass whose commit landed but whose settings call failed.
  assertGitHubOk(await request(permissions, "PUT", { enabled: false }));
  log(`${repo}: disabled Actions`);
  return repull === undefined ? "swept" : "deferred";
}

export async function runShimSweep(argv: string[], options: SweepOptions): Promise<number> {
  const args = parseArgs(argv);
  if (!args.shims) throw new Error("--shims is required");
  const {
    token,
    githubBase = GITHUB_API_BASE,
    log = console.log,
    now = Date.now,
    sleep = Bun.sleep,
    canaryTimeoutMs = CANARY_TIMEOUT_MS,
  } = options;
  let resumeAt = 0;
  const request: RequestGitHub = async (path, method, body, deadline) => {
    if (deadline !== undefined && Math.max(now(), resumeAt) >= deadline) {
      await sleep(Math.max(0, deadline - now()));
      throw canaryTimeout();
    }
    const delay = resumeAt - now();
    if (delay > 0) await sleep(delay);
    const timeout = Math.min(30_000, (deadline ?? Number.POSITIVE_INFINITY) - now());
    if (timeout <= 0) throw canaryTimeout();
    const response = await fetch(`${githubBase}${path}`, {
      method: method ?? "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "nemar-strip-script",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (remaining === "0" || /secondary rate limit/i.test(await response.clone().text())))
    ) {
      throw new RateLimitStop(`GitHub rate limit on ${path} (HTTP ${response.status})`);
    }
    if (remaining !== null && Number(remaining) < 100) {
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      if (Number.isFinite(reset)) resumeAt = Math.max(resumeAt, reset);
    }
    return response;
  };
  let lastCompleted = args.startAfter;
  const logResume = () => {
    log(
      lastCompleted
        ? `resume with --start-after ${lastCompleted}`
        : "resume without --start-after (no repository completed)",
    );
  };
  const counts: Record<SweepStatus, number> = {
    swept: 0,
    preview: 0,
    done: 0,
    deferred: 0,
    refused: 0,
    errored: 0,
    skipped: 0,
  };
  const logCounts = () =>
    log(
      `Summary: ${Object.entries(counts)
        .map(([status, count]) => `${status}=${count}`)
        .join(" ")}`,
    );
  const repos = new Map(args.datasets.map((id) => [id, false]));
  if (repos.size === 0) {
    try {
      for (let page = 1; ; page++) {
        const rows = await githubJson<Array<{ name: string; archived?: boolean }>>(
          await request(`/orgs/${ORG}/repos?type=all&sort=full_name&per_page=100&page=${page}`),
        );
        for (const { name, archived } of rows) {
          if (isValidDatasetId(name)) repos.set(name, archived === true);
        }
        if (rows.length < 100) break;
      }
    } catch (error) {
      if (!(error instanceof RateLimitStop)) throw error;
      log(error.message);
      logCounts();
      logResume();
      return 1;
    }
  }

  let nextCommit = 0;
  const paceCommit = async () => {
    const delay = nextCommit - now();
    if (delay > 0) await sleep(delay);
  };
  const deferred: string[] = [];
  const refused: string[] = [];
  const errored: string[] = [];
  const inert: string[] = [];
  let processed = 0;
  let canaryPassed = false;
  let stopped = false;
  for (const repo of [...repos.keys()].sort()) {
    if (args.startAfter && repo <= args.startAfter) continue;
    if (args.limit !== undefined && processed >= args.limit) {
      stopped = true;
      break;
    }
    // Dataset repositories run no Actions jobs; the App webhook dispatches every check.
    if (!centralCheckDispatchOn({ CENTRAL_CHECK_DISPATCH: "1" }, repo) || repos.get(repo)) {
      const reason = repos.get(repo)
        ? "archived"
        : isDevOwnedDatasetId(repo)
          ? "dev-owned"
          : "shared fixture";
      log(`${repo}: skipped (${reason})`);
      counts.skipped++;
      continue;
    }
    processed++;
    let status: SweepStatus;
    let firstCommit: string | undefined;
    try {
      status = await sweepRepo(repo, request, {
        dryRun: args.dryRun,
        log,
        paceCommit,
        retain(path, reason) {
          log(`${repo}: left ${path} (${reason})`);
          inert.push(`${repo}/${path}`);
        },
        committed(sha) {
          nextCommit = now() + 3_600_000 / (args.perHour ?? 30);
          if (!canaryPassed) firstCommit = sha;
        },
      });
    } catch (error) {
      log(`${repo}: error: ${error instanceof Error ? error.message : String(error)}`);
      status = "errored";
      stopped = error instanceof RateLimitStop;
    }
    // Even if the permissions write failed, verify dispatch before moving on.
    if (firstCommit && !stopped) {
      try {
        const deadline = now() + canaryTimeoutMs;
        const checks = `/repos/${ORG}/${repo}/commits/${firstCommit}/check-runs?check_name=${encodeURIComponent(BIDS_CHECK_NAME)}&per_page=100`;
        while (now() < deadline) {
          const { check_runs } = await githubJson<{
            check_runs: Array<{ name: string; app: { id: number } | null }>;
          }>(await request(checks, "GET", undefined, deadline));
          if (
            check_runs.some(({ name, app }) => name === BIDS_CHECK_NAME && app?.id === NEMAR_APP_ID)
          ) {
            canaryPassed = true;
            log(`${repo}: central dispatch answered`);
            break;
          }
          const delay = Math.min(CANARY_POLL_MS, deadline - now());
          if (delay > 0) await sleep(delay);
        }
        if (!canaryPassed) throw canaryTimeout();
      } catch (error) {
        const message =
          error instanceof Error && error.name === "TimeoutError"
            ? canaryTimeout().message
            : error instanceof Error
              ? error.message
              : String(error);
        log(`${repo}: error: ${message}`);
        status = "errored";
        stopped = true;
      }
    }
    counts[status]++;
    if (status === "deferred") deferred.push(repo);
    if (status === "refused") refused.push(repo);
    if (status === "errored") errored.push(repo);
    // Resume before any unresolved repository, even if a later one succeeded.
    if (refused.length === 0 && errored.length === 0) lastCompleted = repo;
    if (stopped) break;
  }
  logCounts();
  for (const [label, ids] of Object.entries({
    errored,
    refused,
    deferred,
    "inert once Actions is disabled": inert,
  })) {
    if (ids.length > 0) log(`${label}: ${ids.join(", ")}`);
  }
  if (stopped) logResume();
  return counts.errored > 0 || counts.refused > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (args.shims) {
    process.exitCode = await runShimSweep(argv, { token: await ghToken() });
    return;
  }
  const targetPath = `.github/workflows/${args.workflow}`;
  const issueAnchor = args.issue ? `, #${args.issue}` : "";
  const commitMessage = `chore(ci): remove ${args.workflow} (centralized on nemarDatasets/.github${issueAnchor})`;

  const token = await ghToken();
  let catalogPages = 0;
  const catalogFetch: typeof fetch = (input, init) => {
    catalogPages += 1;
    return fetch(input, init);
  };
  const datasets =
    args.datasets.length > 0 ? args.datasets : await listAllDatasetIds(API_BASE, catalogFetch);
  if (args.datasets.length === 0) {
    console.log(`Catalog: ${datasets.length} datasets in ${catalogPages} page(s).`);
  }
  console.log(
    `Stripping ${targetPath} from ${datasets.length} dataset repo(s) under ${ORG} (concurrency ${CONCURRENCY}${args.dryRun ? ", DRY RUN" : ""}).`,
  );
  const results = await runPool(
    datasets,
    (id) => processRepo(id, targetPath, commitMessage, token, args.dryRun),
    CONCURRENCY,
  );

  const summary: Record<RepoResult["status"], number> = {
    deleted: 0,
    absent: 0,
    skipped: 0,
    error: 0,
  };
  for (const r of results) summary[r.status] += 1;

  console.log("");
  console.log(
    `Summary: deleted=${summary.deleted} already-absent=${summary.absent} dry-run=${summary.skipped} errors=${summary.error}`,
  );
  if (summary.error > 0) {
    console.log("Errors:");
    for (const r of results) {
      if (r.status === "error") console.log(`  ${r.repo}: ${r.message ?? "(no message)"}`);
    }
    process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
