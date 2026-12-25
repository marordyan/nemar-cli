/**
 * CI TIER: unit-pure. Pin the release workflow and its trust boundaries.
 * Offline: the resolve step's own `run:` text runs in bash against a `gh` stand-in on PATH.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { HEARTBEAT_REGISTRY } from "../backend/src/services/heartbeat-registry";
import {
  FIRST_PARTY_OIDC_ISSUER,
  FIRST_PARTY_SIGNING_IDENTITY,
} from "../shared/contract/pipeline-release";

interface Job {
  environment?: string;
  if?: string;
  permissions?: Record<string, string>;
  "timeout-minutes": number;
  steps: { name?: string; run?: string; uses?: string; with?: Record<string, string> }[];
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const workflow = parse(read("../.github/workflows/admit-pipeline-release.yml")) as {
  on: Record<string, unknown> & { schedule: { cron: string }[] };
  permissions: Record<string, string>;
  concurrency: unknown;
  jobs: Record<string, Job>;
};
const { jobs } = workflow;
const commands = (job: string) => jobs[job]?.steps.map(({ run }) => run ?? "").join("\n") ?? "";

test("dispatch and the heartbeat-registered poll resolve only numeric image tags", () => {
  expect(workflow.on).toEqual({
    workflow_dispatch: {
      inputs: { version: { description: expect.any(String), required: true, type: "string" } },
    },
    repository_dispatch: { types: ["nemar-process-release"] },
    schedule: [{ cron: "17 6 * * *" }],
  });
  expect(commands("resolve")).toContain(String.raw`^image-nemar-python-v[0-9]+\.[0-9]+\.[0-9]+$`);
  expect(commands("resolve")).toContain('[[ "$tag" =~ $pattern ]]');
  const entry = HEARTBEAT_REGISTRY.find(
    (entry) => entry.source === "github" && entry.workflow === "admit-pipeline-release.yml",
  );
  expect(entry).toMatchObject({
    repo: "nemarOrg/nemar-cli",
    cron: workflow.on.schedule[0]?.cron,
    graceMinutes: 360,
  });
});

test("admission serializes runs for the same version without cancelling them", () => {
  expect(workflow.concurrency).toEqual({
    group:
      "admit-pipeline-release-${{ inputs.version || github.event.client_payload.version || 'poll' }}",
    "cancel-in-progress": false,
  });
});

test("the verification job installs cosign 3.1.4 with installer v4.1.3, pinned by commit", () => {
  // The installer has no floating v4 tag, so `@v4` cannot be resolved by GitHub Actions.
  expect(
    jobs.verify?.steps.filter(({ uses }) => uses?.startsWith("sigstore/cosign-installer@")),
  ).toEqual([
    {
      uses: "sigstore/cosign-installer@756fe2d284c7292c4e9b62c8a28f1e5629c59532",
      with: { "cosign-release": "v3.1.4" },
    },
  ]);
});

test("the verifier uses nemar-cli's pinned identity, issuer and workflow repository", () => {
  expect(FIRST_PARTY_SIGNING_IDENTITY).toBe(
    String.raw`^https://github\.com/nemarOrg/nemar-process/\.github/workflows/image-nemar-python\.yml@refs/(tags/image-nemar-python-v[0-9]+\.[0-9]+\.[0-9]+|heads/main)$`,
  );
  expect(FIRST_PARTY_OIDC_ISSUER).toBe("https://token.actions.githubusercontent.com");
  const verifier = read("../scripts/pipeline-release-verify.ts");
  expect(verifier).toMatch(
    /import \{[^}]*\bFIRST_PARTY_OIDC_ISSUER\b[^}]*\bFIRST_PARTY_SIGNING_IDENTITY\b[^}]*\} from "\.\.\/shared\/contract\/pipeline-release\.js"/,
  );
  expect(commands("verify")).toContain("bun scripts/pipeline-release-verify.ts");
  expect(verifier).toMatch(
    /"--certificate-github-workflow-repository",\s*"nemarOrg\/nemar-process"/,
  );
  expect(verifier).toContain("const identity = FIRST_PARTY_SIGNING_IDENTITY;");
});

test("the verification job does not echo the signing constants", () => {
  expect(commands("verify")).not.toMatch(/FIRST_PARTY_(SIGNING_IDENTITY|OIDC_ISSUER)/);
});

test("conflict issues explain when the stored object fails verification", () => {
  expect(commands("report-conflict")).toContain(
    'if .verification_failed then " The stored object fails verification."',
  );
});

test("only the main branch admits to production and only staging promotes", () => {
  expect(jobs["admit-production"]).toMatchObject({
    environment: "production",
    if: "github.ref == 'refs/heads/main'",
  });
  expect(commands("admit-production")).not.toContain("--promote");
  expect(commands("admit-staging")).toContain("--promote");
  for (const [secret, allowed] of [
    ["PROD_ADMIN_API_KEY", "admit-production"],
    ["TEST_ADMIN_API_KEY", "admit-staging"],
    ["TEST_OWNER_API_KEY", "admit-staging"],
  ]) {
    expect(Object.keys(jobs).filter((name) => JSON.stringify(jobs[name]).includes(secret))).toEqual(
      [allowed],
    );
  }
});

test("only the conflict reporter can write issues, and all jobs have a deadline", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(
    Object.entries(jobs)
      .filter(([, job]) => job.permissions)
      .map(([name, job]) => [name, job.permissions]),
  ).toEqual([["report-conflict", { issues: "write" }]]);
  expect(commands("report-conflict")).toContain("gh issue create");
  for (const job of Object.values(jobs)) expect(job["timeout-minutes"]).toBe(20);
});

describe("the resolve step against a gh stand-in", () => {
  const root = mkdtempSync(join(tmpdir(), "admit-resolve-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const digest = (c: string) => `sha256:${c.repeat(64)}`;
  // The stand-in answers the three gh calls the step makes and logs each one.
  const gh = join(root, "bin", "gh");
  Bun.spawnSync(["mkdir", "-p", join(root, "bin")]);
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
echo "$*" >> "$STANDIN_LOG"
if [[ "$1 $2" == "api --paginate" ]]; then
  printf '%s\\n' image-nemar-python-v0.1.9 image-nemar-python-v0.1.10 image-nemar-python-v0.1.10-rc1
elif [[ "$1" == api && "$2" == */git/ref/tags/* ]]; then
  [[ "$STANDIN_TAG" == present ]] && echo '{"ref":"refs/tags/x"}' && exit 0
  echo '{"message":"Not Found","status":"404"}'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1
elif [[ "$1" == api ]]; then
  case "$STANDIN_RELEASE" in
    missing) echo '{"message":"Not Found","status":"404"}'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
    error) echo 'gh: Server Error (HTTP 502)' >&2; exit 1 ;;
    *) printf '%s' "$STANDIN_RELEASE" ;;
  esac
elif [[ "$1 $2" == "release download" ]]; then
  dir=\${@: -1}
  version=\${3#image-nemar-python-v}
  echo '{"image":{"digest":"${digest("c")}"}}' > "$dir/nemar-python-$version-cpu-digests.json"
  echo '{"image":{"digest":"${digest("a")}"}}' > "$dir/nemar-python-$version-cuda-digests.json"
fi
`,
  );
  chmodSync(gh, 0o755);
  const step = jobs.resolve?.steps.find(
    ({ name }) => name === "Read the release's two digest records",
  );
  const release = (...names: string[]) =>
    JSON.stringify({ assets: names.map((name) => ({ name })) });

  const run = (event: string, standin: string, version = "", tag = "present") => {
    const dir = mkdtempSync(join(root, "run-"));
    const log = join(dir, "gh.log");
    const output = join(dir, "output");
    writeFileSync(log, "");
    writeFileSync(output, "");
    const r = Bun.spawnSync(["bash", "-c", step?.run ?? "exit 99"], {
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        EVENT: event,
        VERSION: version,
        GH_REPO: "nemarOrg/nemar-process",
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        STANDIN_LOG: log,
        STANDIN_RELEASE: standin,
        STANDIN_TAG: tag,
      },
    });
    return {
      code: r.exitCode,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
      output: readFileSync(output, "utf8"),
      calls: readFileSync(log, "utf8"),
    };
  };

  test("a polled tag whose release does not exist yet is a notice and an empty version", () => {
    const r = run("schedule", "missing");
    expect(r.calls).toContain(
      "api repos/nemarOrg/nemar-process/releases/tags/image-nemar-python-v0.1.10",
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("::notice::image-nemar-python-v0.1.10 has no GitHub release yet");
    expect(r.output).toBe("");
  });

  test("a dispatched version whose tag exists but release does not is the same notice", () => {
    const r = run("workflow_dispatch", "missing", "0.2.0");
    expect(r.calls).toContain(
      "api repos/nemarOrg/nemar-process/git/ref/tags/image-nemar-python-v0.2.0",
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("::notice::image-nemar-python-v0.2.0 has no GitHub release yet");
    expect(r.output).toBe("");
  });

  test("a dispatched version that is not a tag fails", () => {
    const r = run("workflow_dispatch", "missing", "0.2.1", "absent");
    expect(r.code).not.toBe(0);
    expect(r.stdout).toContain(
      "::error::image-nemar-python-v0.2.1 is not a tag of nemarOrg/nemar-process",
    );
    expect(r.output).toBe("");
  });

  test("any other API error still fails the job", () => {
    const r = run("schedule", "error");
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("HTTP 502");
    expect(r.output).toBe("");
  });

  test("a release without digest records is a notice and an empty version", () => {
    const r = run("repository_dispatch", release("other.txt"), "0.1.10");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("::notice::image-nemar-python-v0.1.10 has no image digest records");
    expect(r.output).toBe("");
  });

  test("a release with one digest record fails", () => {
    const r = run("schedule", release("nemar-python-0.1.10-cpu-digests.json"));
    expect(r.code).not.toBe(0);
    expect(r.output).toBe("");
  });

  test("a release with both records outputs the version and both digests", () => {
    const r = run(
      "schedule",
      release("nemar-python-0.1.10-cpu-digests.json", "nemar-python-0.1.10-cuda-digests.json"),
    );
    expect(r.code).toBe(0);
    expect(r.output).toBe(`cuda=${digest("a")}\ncpu=${digest("c")}\nversion=0.1.10\n`);
  });
});
