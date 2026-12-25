/**
 * CI TIER: process. Uses a loopback GitHub stand-in.
 */
import { expect, test } from "bun:test";
import { getWorkflowTemplates } from "../backend/src/services/github/workflows";
import { listAllDatasetIds, runShimSweep } from "../scripts/strip-per-repo-workflow";
import { BIDS_CHECK_NAME } from "../shared/dataset-checks";
import { NEMAR_APP_BOT_LOGIN, NEMAR_APP_ID } from "../shared/nemar-app";

const repo = "nm000501";
const secondRepo = "nm000502";
const prefix = ".github/workflows/";
const templates = getWorkflowTemplates();
const paths = templates.map(({ path }) => path);
const [bidsPath, versionPath, mergePath] = paths;
const [, { content: version }, { content: merge }] = templates;
const retainedReason = "not a shim; inert once Actions is disabled";
const depositorJob = "  depositor:\n    steps:\n      - run: echo depositor\n";

interface Fixture {
  files?: Map<string, string>;
  archived?: boolean;
  actionsEnabled?: boolean;
  moveAt?: "scan" | "commit" | "update";
  failDisable?: boolean;
  empty?: boolean;
  truncated?: boolean;
  symlink?: string;
  pulls?: Array<{ user: { login: string }; number: number }>;
  checks?: Array<{ name: string; app: { id: number } }>;
  permissionsError?: { status: number; remaining?: string; message?: string };
  lowQuota?: boolean;
}

function dataset(options: Fixture = {}) {
  return {
    options,
    files: options.files ?? new Map(templates.map(({ path, content }) => [path, content])),
    actionsEnabled: options.actionsEnabled ?? true,
    head: "original-head",
    removals: [] as string[],
    failDisable: options.failDisable,
  };
}

function githubStandIn(fixtures: Record<string, Fixture> = { [repo]: {} }) {
  const repos = new Map(Object.entries(fixtures).map(([id, fixture]) => [id, dataset(fixture)]));
  const writes: Array<{ id: string; method: string; route: string; body: unknown }> = [];
  const reads: string[] = [];
  const waits: number[] = [];
  const lines: string[] = [];
  let now = 1_000_000;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const { method } = request;
      if (method === "GET") reads.push(url.pathname + url.search);
      if (url.pathname === "/orgs/nemarDatasets/repos") {
        const tooling = Array.from({ length: 100 }, (_, i) => ({ name: `tooling-${i}` }));
        return Response.json(
          url.searchParams.get("page") === "1"
            ? tooling
            : [...repos].map(([name, { options }]) => ({ name, archived: options.archived })),
        );
      }
      const [, , org, id, ...suffix] = url.pathname.split("/");
      const state = repos.get(id);
      const route = `/${suffix.join("/")}`;
      if (org !== "nemarDatasets" || !state) return new Response(null, { status: 404 });
      const { options, files } = state;
      if (method === "GET") {
        if (route === "/actions/permissions") {
          if (options.permissionsError) {
            const { status, remaining, message } = options.permissionsError;
            return Response.json(
              { message },
              {
                status,
                headers: remaining === undefined ? {} : { "x-ratelimit-remaining": remaining },
              },
            );
          }
          return Response.json(
            { enabled: state.actionsEnabled },
            {
              headers: options.lowQuota
                ? { "x-ratelimit-remaining": "99", "x-ratelimit-reset": String(now / 1000 + 3) }
                : {},
            },
          );
        }
        if (route === "/pulls") {
          expect(url.searchParams.get("state")).toBe("open");
          expect(url.searchParams.get("base")).toBe("main");
          expect(url.searchParams.get("per_page")).toBe("100");
          const offset = (Number(url.searchParams.get("page") ?? "1") - 1) * 100;
          return Response.json((options.pulls ?? []).slice(offset, offset + 100));
        }
        if (route === "/git/ref/heads/main") {
          if (options.empty)
            return Response.json({ message: "Git Repository is empty." }, { status: 409 });
          return Response.json({ object: { sha: state.head } });
        }
        if (route === `/git/commits/${state.head}`)
          return Response.json({ tree: { sha: "root-tree" } });
        if (route === "/git/trees/root-tree")
          return Response.json({ tree: [{ path: ".github", type: "tree", sha: "github-tree" }] });
        if (route === "/git/trees/github-tree")
          return Response.json({
            tree: [{ path: "workflows", type: "tree", sha: "workflow-tree" }],
          });
        if (route === "/git/trees/workflow-tree") {
          return Response.json({
            truncated: options.truncated ?? false,
            tree: [...files.keys()].map((path) => ({
              path: path.slice(prefix.length),
              sha: path.slice(prefix.length),
              type: "blob",
              mode: path === options.symlink ? "120000" : "100644",
            })),
          });
        }
        if (route.startsWith("/git/blobs/")) {
          if (options.moveAt === "scan") state.head = "concurrent-head";
          const content = files.get(prefix + route.slice("/git/blobs/".length));
          if (content !== undefined) {
            return Response.json({
              encoding: "base64",
              content: Buffer.from(content).toString("base64"),
            });
          }
        }
        if (route === "/commits/new-commit/check-runs") {
          expect(state.head).toBe("new-commit");
          expect(url.searchParams.get("check_name")).toBe(BIDS_CHECK_NAME);
          return Response.json({
            check_runs: options.checks ?? [{ name: BIDS_CHECK_NAME, app: { id: NEMAR_APP_ID } }],
          });
        }
      } else {
        const body = await request.json();
        writes.push({ id, method, route, body });
        if (method === "POST" && route === "/git/trees") {
          const tree = body as { base_tree: string; tree: Array<{ path: string; sha: null }> };
          expect(tree.base_tree).toBe("root-tree");
          expect(tree.tree.every(({ path, sha }) => files.has(path) && sha === null)).toBe(true);
          state.removals = tree.tree.map(({ path }) => path);
          return Response.json({ sha: "new-tree" }, { status: 201 });
        }
        if (method === "POST" && route === "/git/commits") {
          expect(body).toMatchObject({ tree: "new-tree", parents: ["original-head"] });
          if (options.moveAt === "commit") state.head = "concurrent-head";
          return Response.json({ sha: "new-commit" }, { status: 201 });
        }
        if (method === "PATCH" && route === "/git/refs/heads/main") {
          if (options.moveAt === "update") state.head = "concurrent-head";
          if (state.head !== "original-head" && !(body as { force?: boolean }).force) {
            return Response.json({ message: "Update is not a fast forward" }, { status: 422 });
          }
          state.head = "new-commit";
          for (const path of state.removals) files.delete(path);
          return Response.json({ object: { sha: state.head } });
        }
        if (method === "PUT" && route === "/actions/permissions") {
          expect(body).toEqual({ enabled: false });
          if (state.failDisable) {
            state.failDisable = false;
            return new Response(null, { status: 403 });
          }
          state.actionsEnabled = false;
          return new Response(null, { status: 204 });
        }
      }
      return new Response(`Unexpected ${method} ${url.pathname}`, { status: 404 });
    },
  });
  return {
    repos,
    lines,
    reads,
    waits,
    writes,
    run: (...args: string[]) =>
      runShimSweep(["--shims", ...args], {
        githubBase: server.url.origin,
        token: "test-token",
        log: (line) => lines.push(line),
        now: () => now,
        sleep: async (ms) => {
          waits.push(ms);
          now += ms;
        },
        canaryTimeoutMs: 30_000,
      }),
    stop: () => server.stop(true),
  };
}

async function withGitHub(
  fixtures: Record<string, Fixture>,
  check: (github: ReturnType<typeof githubStandIn>) => Promise<void>,
) {
  const github = githubStandIn(fixtures);
  try {
    await check(github);
  } finally {
    github.stop();
  }
}

interface CatalogResponse {
  datasets: Array<{ dataset_id: string }>;
  total_count?: unknown;
  fallback?: boolean;
}

function catalogStandIn(
  respond: (offset: number) => CatalogResponse | Response,
  options: { failAfterRequests?: number } = {},
) {
  const requests: Array<{ limit: string | null; offset: number }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/datasets") return new Response(null, { status: 404 });
      const offset = Number(url.searchParams.get("offset"));
      requests.push({ limit: url.searchParams.get("limit"), offset });
      if (options.failAfterRequests !== undefined && requests.length > options.failAfterRequests) {
        return Response.json({ error: "stand-in request safety limit" }, { status: 599 });
      }
      const page = respond(offset);
      return page instanceof Response ? page : Response.json(page);
    },
  });
  return {
    url: server.url.origin,
    requests,
    stop: () => server.stop(true),
  };
}

function catalogRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    dataset_id: `nm${String(index + 1).padStart(6, "0")}`,
  }));
}

test("legacy catalog listing pages through all datasets in order", async () => {
  const rows = catalogRows(450);
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: rows.length,
  }));
  try {
    expect(await listAllDatasetIds(catalog.url)).toEqual(rows.map(({ dataset_id }) => dataset_id));
    expect(catalog.requests).toEqual([
      { limit: "200", offset: 0 },
      { limit: "200", offset: 200 },
      { limit: "200", offset: 400 },
    ]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing fails when a page ends before total_count", async () => {
  const rows = catalogRows(450);
  const catalog = catalogStandIn((offset) => ({
    datasets: offset === 400 ? [] : rows.slice(offset, offset + 200),
    total_count: rows.length,
  }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog listing short: read 400 of 450 datasets",
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200, 400]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing rejects a changed total_count", async () => {
  const rows = catalogRows(450);
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: offset === 200 ? 451 : rows.length,
  }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog changed while listing: total_count 450 then 451; rerun",
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing stops after 100 full pages", async () => {
  const catalog = catalogStandIn(
    (offset) => ({
      datasets: Array.from({ length: 200 }, (_, index) => ({
        dataset_id: `nm${String(offset + index + 1).padStart(6, "0")}`,
      })),
      total_count: 1_000_000,
    }),
    { failAfterRequests: 100 },
  );
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog listing did not end after 100 pages",
    );
    expect(catalog.requests).toHaveLength(100);
  } finally {
    catalog.stop();
  }
}, 10_000);

test("filtered catalog ids still count toward total_count", async () => {
  const rows = catalogRows(450);
  rows[31] = { dataset_id: "ds000001" };
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: rows.length,
  }));
  try {
    expect(await listAllDatasetIds(catalog.url)).toEqual(
      rows.map(({ dataset_id }) => dataset_id).filter((id) => id !== "ds000001"),
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200, 400]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing rejects duplicate ids across pages", async () => {
  const rows = catalogRows(450);
  rows[201] = { dataset_id: rows[0].dataset_id };
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: rows.length,
  }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog order shifted while listing (duplicate nm000001); rerun",
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing rejects a fallback page", async () => {
  const catalog = catalogStandIn(() => ({ datasets: [], total_count: 0, fallback: true }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog listing unavailable: server returned a fallback page; rerun",
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing probes past a full page with a degraded count", async () => {
  const rows = catalogRows(450);
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: offset === 0 ? 200 : rows.length,
  }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog changed while listing: total_count 200 then 450; rerun",
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing accepts an empty probe after a full final page", async () => {
  const rows = catalogRows(400);
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: rows.length,
  }));
  try {
    expect(await listAllDatasetIds(catalog.url)).toEqual(rows.map(({ dataset_id }) => dataset_id));
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200, 400]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing rejects rows past an unchanged total_count", async () => {
  const rows = catalogRows(201);
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + 200),
    total_count: 200,
  }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      "catalog changed while listing: read 201 rows for total_count 200; rerun",
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200]);
  } finally {
    catalog.stop();
  }
});

test.each([
  { label: "HTTP failure", status: 500, message: "returned HTTP 500" },
  { label: "non-JSON response", status: 200, message: "returned invalid JSON (HTTP 200)" },
])("legacy catalog listing stops at a $label", async ({ status, message }) => {
  const rows = catalogRows(450);
  const catalog = catalogStandIn((offset) => {
    if (offset === 200) return new Response("unavailable", { status });
    return { datasets: rows.slice(offset, offset + 200), total_count: rows.length };
  });
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      `GET ${catalog.url}/datasets?limit=200&offset=200 ${message}`,
    );
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200]);
  } finally {
    catalog.stop();
  }
});

test("legacy catalog listing resumes after a short middle page", async () => {
  const rows = catalogRows(450);
  const catalog = catalogStandIn((offset) => ({
    datasets: rows.slice(offset, offset + (offset === 200 ? 50 : 200)),
    total_count: rows.length,
  }));
  try {
    expect(await listAllDatasetIds(catalog.url)).toEqual(rows.map(({ dataset_id }) => dataset_id));
    expect(catalog.requests.map(({ offset }) => offset)).toEqual([0, 200, 250, 450]);
  } finally {
    catalog.stop();
  }
});

test.each([
  ["missing", undefined],
  ["not numeric", "450"],
])("legacy catalog listing rejects a %s total_count", async (_label, total_count) => {
  const catalog = catalogStandIn(() => ({ datasets: [], total_count }));
  try {
    await expect(listAllDatasetIds(catalog.url)).rejects.toThrow(
      `catalog listing short: read 0 of ${String(total_count)} datasets`,
    );
  } finally {
    catalog.stop();
  }
});

test("all three current shims are removed in one commit before disabling Actions", async () => {
  await withGitHub({ [repo]: {} }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.writes.map(({ method, route }) => `${method} ${route}`)).toEqual([
      "POST /git/trees",
      "POST /git/commits",
      "PATCH /git/refs/heads/main",
      "PUT /actions/permissions",
    ]);
    expect([...(github.repos.get(repo)?.files.keys() ?? [])]).toEqual([]);
    expect(github.repos.get(repo)?.head).toBe("new-commit");
    expect(github.repos.get(repo)?.actionsEnabled).toBe(false);
    expect(github.lines).toContain(`${repo}: removed 3`);
    expect(github.lines).toContain(`${repo}: central dispatch answered`);
  });
});

test("both historical pull_request shims are removed", async () => {
  const files = new Map([
    [bidsPath, legacyBids],
    [versionPath, legacyVersion],
  ]);
  await withGitHub({ [repo]: { files } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.writes.filter(({ route }) => route === "/git/commits")).toHaveLength(1);
    expect(files.size).toBe(0);
  });
});

test("dispatch-release also works without the retired cleanup job", async () => {
  const files = new Map([[mergePath, merge.split("\n  cleanup-staging:")[0]]]);
  await withGitHub({ [repo]: { files } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(files.size).toBe(0);
    expect(github.lines).toContain(`${repo}: removed 1`);
  });
});

test.each([
  ["depositor workflow", versionPath, `name: Depositor checks\njobs:\n${depositorJob}`],
  ["extra depositor job", versionPath, version + depositorJob],
  ["extra dispatch step", versionPath, `${version}      - run: echo extra\n`],
  ["renamed second job", mergePath, merge.replace("  cleanup-staging:", "  cleanup-owned:")],
  [
    "wrong event_type",
    versionPath,
    version.replace("event_type=run-version-check", "event_type=run-bids-validation"),
  ],
  [
    "token step with run",
    versionPath,
    version.replace("        with:", "        run: echo extra\n        with:"),
  ],
  [
    "dispatch step with uses",
    versionPath,
    version.replace("        run: |", "        uses: depositor/check@v1\n        run: |"),
  ],
  [
    "non-token action",
    versionPath,
    version.replace("actions/create-github-app-token@v1", "actions/checkout@v4"),
  ],
  ["invalid YAML", versionPath, `unclosed: [\n${version}`],
  ["wrong cleanup command", mergePath, merge.replace("s3://nemar/staging/", "s3://nemar/public/")],
  ["extra cleanup step", mergePath, `${merge}      - run: echo extra\n`],
  [
    "dispatch GET",
    versionPath,
    version.replace("event_type=run-version-check", "event_type=run-version-check -X GET"),
  ],
])("a %s survives while the other two shims are removed", async (_variant, path, content) => {
  const otherPath = `${prefix}depositor-lint.yml`;
  const files = new Map(templates.map((template) => [template.path, template.content]));
  files.set(path, content);
  files.set(otherPath, depositorJob);
  await withGitHub({ [repo]: { files } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.writes.filter(({ route }) => route === "/git/commits")).toHaveLength(1);
    expect([...files]).toEqual([
      [path, content],
      [otherPath, depositorJob],
    ]);
    expect(github.lines).toContain(`${repo}: left ${path} (${retainedReason})`);
    expect(github.lines).toContain(`${repo}: left ${otherPath} (inert once Actions is disabled)`);
    expect(github.lines).toContain(
      `inert once Actions is disabled: ${repo}/${path}, ${repo}/${otherPath}`,
    );
    expect(github.lines).toContain(`${repo}: removed 2`);
    expect(github.repos.get(repo)?.actionsEnabled).toBe(false);
  });
});

test("production sandbox is swept and dev-owned and shared fixtures are skipped", async () => {
  await withGitHub({ xx000001: {} }, async (github) => {
    expect(await github.run("--apply", "xx000001", "xx090001", "nm099998", "nm099999")).toBe(0);
    expect(new Set(github.writes.map(({ id }) => id))).toEqual(new Set(["xx000001"]));
    expect(github.lines).toContain("nm099998: skipped (dev-owned)");
    expect(github.lines).toContain("xx090001: skipped (dev-owned)");
    expect(github.lines).toContain("nm099999: skipped (shared fixture)");
    expect(github.lines).toContain("xx000001: removed 3");
    expect(github.reads.every((path) => path.includes("/xx000001/"))).toBe(true);
  });
});

test.each(["scan", "commit", "update"] as const)(
  "a head moved at %s leaves workflows and Actions intact",
  async (moveAt) => {
    await withGitHub({ [repo]: { moveAt } }, async (github) => {
      expect(await github.run("--apply", repo)).toBe(1);
      expect(github.lines).toContain(`${repo}: refused (head moved)`);
      expect(github.lines).toContain(`refused: ${repo}`);
      const state = github.repos.get(repo);
      expect(state?.head).toBe("concurrent-head");
      expect([...(state?.files.keys() ?? [])]).toEqual(paths);
      expect(state?.actionsEnabled).toBe(true);
      expect(github.writes.some(({ method }) => method === "PUT")).toBe(false);
      if (moveAt === "scan") expect(github.writes).toEqual([]);
      if (moveAt === "commit")
        expect(github.writes.some(({ method }) => method === "PATCH")).toBe(false);
    });
  },
);

test("the default previews shim removal and Actions settings with zero writes", async () => {
  await withGitHub({ [repo]: {}, [secondRepo]: {} }, async (github) => {
    expect(await github.run("--limit", "1")).toBe(0);
    expect(github.writes).toEqual([]);
    expect(github.lines).toContain(`${repo}: would remove ${bidsPath}`);
    expect(github.lines).toContain(`${repo}: would remove ${versionPath}`);
    expect(github.lines).toContain(`${repo}: would remove ${mergePath}`);
    expect(github.lines).toContain(`${repo}: would disable Actions`);
    expect(github.reads.some((path) => path.includes(`/${secondRepo}/`))).toBe(false);
  });
});

test("apply and dry run together throw before any request", async () => {
  await withGitHub({ [repo]: {} }, async (github) => {
    await expect(github.run("--apply", "--dry-run", repo)).rejects.toThrow("Choose either");
    expect(github.reads).toEqual([]);
    expect(github.writes).toEqual([]);
  });
});

test("invalid dataset ids and cursors throw before any request", async () => {
  await withGitHub({ [repo]: {} }, async (github) => {
    await expect(github.run("--apply", "xx900001")).rejects.toThrow("Invalid dataset ID");
    await expect(github.run("--start-after", "../not-a-dataset")).rejects.toThrow(
      "valid dataset ID",
    );
    expect(github.reads).toEqual([]);
    expect(github.writes).toEqual([]);
  });
});

test("a truncated workflow tree errors before any write", async () => {
  await withGitHub({ [repo]: { truncated: true } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(1);
    expect(github.lines).toContain(`${repo}: error: incomplete Git tree`);
    expect(github.lines).toContain(`errored: ${repo}`);
    expect(github.writes).toEqual([]);
  });
});

test("a symlink at a shim path is listed and its blob is never read", async () => {
  await withGitHub({ [repo]: { symlink: versionPath } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.reads.some((path) => path.endsWith("/git/blobs/version-check.yml"))).toBe(false);
    expect([...(github.repos.get(repo)?.files.keys() ?? [])]).toEqual([versionPath]);
    expect(github.lines).toContain(`${repo}: left ${versionPath} (${retainedReason})`);
  });
});

test("an open bot re-pull defers git writes and still disables Actions", async () => {
  const ordinary = Array.from({ length: 100 }, (_, number) => ({
    user: { login: "depositor" },
    number,
  }));
  const pulls = [...ordinary, { user: { login: NEMAR_APP_BOT_LOGIN }, number: 321 }];
  await withGitHub({ [repo]: { pulls } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.reads.slice(0, 4).map((path) => path.split(repo)[1])).toEqual([
      "/actions/permissions",
      "/pulls?state=open&base=main&per_page=100",
      "/pulls?state=open&base=main&per_page=100&page=2",
      "/git/ref/heads/main",
    ]);
    expect(github.writes.map(({ method, route }) => `${method} ${route}`)).toEqual([
      "PUT /actions/permissions",
    ]);
    expect(github.lines).toContain(`${repo}: deferred: open re-pull PR #321`);
    expect(github.lines).toContain(`deferred: ${repo}`);
    expect(github.lines).toContain(
      `inert once Actions is disabled: ${paths.map((path) => `${repo}/${path}`).join(", ")}`,
    );
  });
});

test("a 409 empty repo has no shims and still disables Actions", async () => {
  await withGitHub({ [repo]: { empty: true } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.writes.map(({ method }) => method)).toEqual(["PUT"]);
    expect(github.lines).toContain(`${repo}: removed 0`);
    expect(github.repos.get(repo)?.actionsEnabled).toBe(false);
  });
});

test("a failed permissions write can be retried without a second commit", async () => {
  await withGitHub({ [repo]: { failDisable: true } }, async (github) => {
    expect(await github.run("--apply", repo)).toBe(1);
    expect(github.repos.get(repo)?.actionsEnabled).toBe(true);
    expect(github.lines).toContain(`${repo}: central dispatch answered`);
    expect(await github.run("--apply", repo)).toBe(0);
    expect(github.writes.filter(({ route }) => route === "/git/commits")).toHaveLength(1);
    expect(github.repos.get(repo)?.actionsEnabled).toBe(false);
    expect(github.lines).toContain(`${repo}: removed 0`);
  });
});

test("done has no write or delay and pacing only separates commits", async () => {
  const done = { actionsEnabled: false, files: new Map<string, string>() };
  await withGitHub({ [repo]: {}, [secondRepo]: done }, async (github) => {
    expect(await github.run("--apply", repo, secondRepo)).toBe(0);
    expect(github.lines).toContain(`${secondRepo}: done`);
    expect(github.writes.every(({ id }) => id === repo)).toBe(true);
    expect(github.waits).toEqual([]);
  });
  await withGitHub({ [repo]: {}, [secondRepo]: {}, nm000503: {} }, async (github) => {
    expect(await github.run("--apply", "--per-hour", "60", "nm000503", repo, secondRepo)).toBe(0);
    expect(github.waits).toEqual([60_000, 60_000]);
    expect(github.reads.filter((path) => path.includes("/check-runs?"))).toHaveLength(1);
  });
  await withGitHub({ [repo]: {}, [secondRepo]: {} }, async (github) => {
    expect(await github.run("--apply", repo, secondRepo)).toBe(0);
    expect(github.waits).toEqual([120_000]);
  });
});

test("start-after is exclusive and limit counts sorted eligible repositories", async () => {
  const fixtures = {
    on000002: {},
    nm000001: {},
    on000001: {},
    nm099999: {},
    on000000: { archived: true },
  };
  await withGitHub(fixtures, async (github) => {
    expect(await github.run("--apply", "--start-after", "nm000001", "--limit", "1")).toBe(0);
    expect(github.lines).toContain("nm099999: skipped (shared fixture)");
    expect(github.lines).toContain("on000000: skipped (archived)");
    expect(github.lines).toContain("resume with --start-after on000001");
    expect(new Set(github.writes.map(({ id }) => id))).toEqual(new Set(["on000001"]));
    expect(
      github.reads
        .filter((path) => path.startsWith("/repos/"))
        .every((path) => path.includes("/on000001/")),
    ).toBe(true);
  });
});

test("limit resume point stays before the first error despite later success", async () => {
  await withGitHub(
    { [repo]: {}, [secondRepo]: { permissionsError: { status: 500 } }, nm000503: {}, nm000504: {} },
    async (github) => {
      expect(await github.run("--limit", "3")).toBe(1);
      expect(github.lines).toContain(`errored: ${secondRepo}`);
      expect(github.lines).toContain(`resume with --start-after ${repo}`);
      expect(github.reads).toContain("/repos/nemarDatasets/nm000503/actions/permissions");
      expect(github.reads).not.toContain("/repos/nemarDatasets/nm000504/actions/permissions");
    },
  );
});

test("quota below 100 waits until the reset before sending the next request", async () => {
  await withGitHub({ [repo]: { lowQuota: true } }, async (github) => {
    expect(await github.run(repo)).toBe(0);
    expect(github.waits).toEqual([3000]);
  });
});

test.each([
  { status: 429 },
  { status: 403, remaining: "0" },
  { status: 403, remaining: "25", message: "You have exceeded a secondary rate limit." },
])(
  "rate limit stops the sweep and prints the last completed id ($status $remaining)",
  async (permissionsError) => {
    const done = { actionsEnabled: false, files: new Map<string, string>() };
    await withGitHub(
      { [repo]: done, [secondRepo]: { permissionsError }, nm000503: {} },
      async (github) => {
        expect(await github.run("--apply", "nm000503", secondRepo, repo)).toBe(1);
        expect(github.lines).toContain(`resume with --start-after ${repo}`);
        expect(github.lines).toContain(`errored: ${secondRepo}`);
        expect(github.reads.some((path) => path.includes("/nm000503/"))).toBe(false);
        expect(github.writes).toEqual([]);
      },
    );
  },
);

test.each([
  ["missing", []],
  [
    "unrelated",
    [
      { name: BIDS_CHECK_NAME, app: { id: 123 } },
      { name: "Other check", app: { id: NEMAR_APP_ID } },
    ],
  ],
])("a %s canary check stops before touching the second repo", async (_variant, checks) => {
  await withGitHub({ [repo]: { checks }, [secondRepo]: {} }, async (github) => {
    expect(await github.run("--apply", repo, secondRepo)).toBe(1);
    expect(github.lines).toContain(
      `${repo}: error: central dispatch did not answer; is CENTRAL_CHECK_DISPATCH on in production?`,
    );
    expect(github.reads.some((path) => path.includes(`/${secondRepo}/`))).toBe(false);
    expect(github.writes.some(({ id }) => id === secondRepo)).toBe(false);
    expect(github.waits).toEqual([15_000, 15_000]);
    expect(github.repos.get(repo)?.actionsEnabled).toBe(false);
  });
});

test("the sweep leaves the canary and re-pull identity values in the shared constants", async () => {
  const source = await Bun.file(
    new URL("../scripts/strip-per-repo-workflow.ts", import.meta.url),
  ).text();
  for (const literal of [
    String(NEMAR_APP_ID),
    BIDS_CHECK_NAME,
    encodeURIComponent(BIDS_CHECK_NAME),
    NEMAR_APP_BOT_LOGIN,
  ]) {
    expect({ literal, inSweep: source.includes(literal) }).toEqual({ literal, inSweep: false });
  }
});

// Blobs from the deployed pull_request workflows.
const legacyBids = `name: BIDS Validation

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  workflow_dispatch:

jobs:
  dispatch:
    name: Dispatch central BIDS validation
    runs-on: ubuntu-latest
    timeout-minutes: 2
    permissions: {}
    steps:
      - name: Mint App token scoped to .github
        id: app-token
        uses: actions/create-github-app-token@v1
        with:
          app-id: \${{ secrets.NEMAR_APP_ID }}
          private-key: \${{ secrets.NEMAR_APP_PRIVATE_KEY }}
          owner: nemarDatasets
          # The dispatch target is the .github repo; the token needs
          # actions:write on .github. The central workflow mints a
          # separate per-dataset token internally for the checkout step.
          repositories: .github

      - name: Dispatch run-bids-validation
        env:
          GH_TOKEN: \${{ steps.app-token.outputs.token }}
        run: |
          set -euo pipefail
          DATASET_ID="\${{ github.event.repository.name }}"
          # On pull_request events the head is the PR's head; on push
          # events it's the pushed commit. Fall back so both shapes work.
          HEAD_SHA="\${{ github.event.pull_request.head.sha || github.sha }}"
          REF="\${{ github.event.pull_request.head.ref || github.ref_name }}"
          PR_NUMBER="\${{ github.event.pull_request.number || '' }}"
          echo "Dispatching run-bids-validation for $DATASET_ID @ $HEAD_SHA (ref=$REF, PR=$PR_NUMBER)"
          gh api "repos/nemarDatasets/.github/dispatches" \\
            -f event_type=run-bids-validation \\
            -f "client_payload[dataset_id]=$DATASET_ID" \\
            -f "client_payload[ref]=$REF" \\
            -f "client_payload[head_sha]=$HEAD_SHA" \\
            -f "client_payload[pr_number]=$PR_NUMBER" \\
            -f "client_payload[validator_version]=3.0.2"
`;

const legacyVersion = `name: Version Check

on:
  pull_request:
    branches: [main]
  workflow_dispatch:

jobs:
  dispatch:
    name: Dispatch central version check
    runs-on: ubuntu-latest
    timeout-minutes: 2
    permissions: {}
    steps:
      - name: Mint App token scoped to .github
        id: app-token
        uses: actions/create-github-app-token@v1
        with:
          app-id: \${{ secrets.NEMAR_APP_ID }}
          private-key: \${{ secrets.NEMAR_APP_PRIVATE_KEY }}
          owner: nemarDatasets
          repositories: .github

      - name: Dispatch run-version-check
        env:
          GH_TOKEN: \${{ steps.app-token.outputs.token }}
        run: |
          set -euo pipefail
          DATASET_ID="\${{ github.event.repository.name }}"
          HEAD_SHA="\${{ github.event.pull_request.head.sha || github.sha }}"
          REF="\${{ github.event.pull_request.head.ref || github.ref_name }}"
          PR_NUMBER="\${{ github.event.pull_request.number || '' }}"
          echo "Dispatching run-version-check for $DATASET_ID @ $HEAD_SHA (ref=$REF, PR=$PR_NUMBER)"
          gh api "repos/nemarDatasets/.github/dispatches" \\
            -f event_type=run-version-check \\
            -f "client_payload[dataset_id]=$DATASET_ID" \\
            -f "client_payload[ref]=$REF" \\
            -f "client_payload[head_sha]=$HEAD_SHA" \\
            -f "client_payload[pr_number]=$PR_NUMBER"
`;
