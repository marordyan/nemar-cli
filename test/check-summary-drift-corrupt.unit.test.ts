/**
 * The weekly drift workflow counts a corrupt summary.json as drift and reports it in its own
 * section (#631), and pages (P1) only on a permission majority that a re-probe 15 minutes later
 * confirms (#632). The two Python blocks are extracted from the workflow with the repo's `yaml`
 * dependency and run for real against fixture coverage reports, with the report's path
 * redirected to a temporary directory; nothing else of the workflow (curl, gh, the sleep) runs,
 * so the steps' conditions are read from the parsed workflow.
 *
 * MUTATIONS (each fails a test below): compute majority_permission from `error` instead of
 * `error_permission` (the transport-majority case); gate the P1 on the first probe's output
 * (the re-probe case).
 *
 * CI TIER: unit-pure.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const WORKFLOW = join(import.meta.dir, "..", ".github", "workflows", "check-summary-drift.yml");
const work = mkdtempSync(join(tmpdir(), "drift-corrupt-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

interface Step {
  id?: string;
  run?: string;
}

/**
 * The Python heredoc of the step with this id, with `/tmp/coverage.json` redirected when the
 * script names it. The `fetch` step writes its parser to a file (`cat > ... << 'PYEOF'`) that
 * takes the report's path as its argument, so the re-probe step runs the same rule.
 */
function pythonOf(stepId: string, coveragePath: string): string {
  const doc = parse(readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  const step = Object.values(doc.jobs)
    .flatMap((j) => j.steps)
    .find((s) => s.id === stepId);
  const match = /<< 'PYEOF'\n([\s\S]*?)\n\s*PYEOF/.exec(step?.run ?? "");
  expect(match, `no Python heredoc in step ${stepId}`).not.toBeNull();
  // Dedent by the heredoc's common margin. The YAML parser already removed the block's own
  // indentation, so this is usually zero; stripping a FIXED width instead cut into any Python
  // line nested ten or more spaces deep.
  const lines = (match?.[1] ?? "").split("\n");
  const margin = Math.min(
    ...lines.filter((l) => l.trim() !== "").map((l) => /^ */.exec(l)?.[0].length ?? 0),
  );
  const text = lines.map((l) => l.slice(margin)).join("\n");
  return text.replaceAll("/tmp/coverage.json", coveragePath);
}

async function runPython(script: string, outputPath: string, name: string, args: string[] = []) {
  writeFileSync(join(work, `${name}.py`), script);
  const proc = Bun.spawn(["python3", "-I", join(work, `${name}.py`), ...args], {
    env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: outputPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  expect(exitCode, await new Response(proc.stderr).text()).toBe(0);
}

/** Parse a GITHUB_OUTPUT file: `k=v` lines and `k<<DELIM` blocks. */
function parseOutputs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^(\w+)<<(\w+)$/.exec(lines[i]);
    if (heredoc) {
      const end = lines.indexOf(heredoc[2], i + 1);
      out[heredoc[1]] = lines.slice(i + 1, end).join("\n");
      i = end;
      continue;
    }
    const kv = /^(\w+)=(.*)$/.exec(lines[i]);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
}

const row = (id: string, state: Record<string, unknown>) => ({
  dataset_id: id,
  version: "1.0.0",
  doi: `10.82901/nemar.${id}.v1.0.0`,
  concept_doi: null,
  state,
});

const CORRUPT_ROW = row("nm000902", {
  kind: "corrupt",
  reason: "invalid JSON: Unexpected token '<'",
  preview: "<html>|@everyone `x`\nsecond line",
});

async function runBoth(name: string, report: Record<string, unknown>) {
  const coverage = join(work, `${name}.json`);
  const output = join(work, `${name}.out`);
  writeFileSync(coverage, JSON.stringify(report));
  writeFileSync(output, "");
  await runPython(pythonOf("fetch", coverage), output, `${name}-fetch`, [coverage]);
  await runPython(pythonOf("body", coverage), output, `${name}-body`);
  return parseOutputs(readFileSync(output, "utf8"));
}

describe("check-summary-drift: corrupt summaries (#631)", () => {
  test("a report whose only drift is corrupt still counts as drift, with its own section", async () => {
    const outputs = await runBoth("only-corrupt", {
      generated_at: "2026-12-02T00:00:00Z",
      target_schema: "1.1",
      totals: { versions: 2, ok: 1, stale: 0, missing: 0, corrupt: 1, error: 0 },
      versions: [row("nm000901", { kind: "ok", schema_version: "1.1" }), CORRUPT_ROW],
    });
    expect(outputs.drift).toBe("1");
    expect(outputs.corrupt).toBe("1");
    expect(outputs.majority_errored).toBe("false");
    expect(outputs.body).toContain("- corrupt: **1**");
    const [, corruptSection] = outputs.body.split("### Corrupt summary.json");
    expect(corruptSection).toContain("nm000902");
    expect(corruptSection).toContain("invalid JSON: Unexpected token");
    // The preview is neutralized: no raw tag, pipe, backtick or mention, and one line.
    expect(corruptSection).toContain("&lt;html&gt;&#124;&#64;everyone &#96;x&#96; second line");
    // A corrupt row is not in the table of backfillable versions.
    const [drifted] = outputs.body.split("### Corrupt summary.json");
    expect(drifted).not.toContain("nm000902");
    // Nothing backfillable, so no fix block pointing at a command that dispatches nothing.
    expect(outputs.body).not.toContain("### Fix");
    expect(outputs.body).not.toContain("--apply --yes");
  });

  test("an older backend's totals, with no corrupt key, still work", async () => {
    const outputs = await runBoth("older-backend", {
      generated_at: "2026-12-02T00:00:00Z",
      target_schema: "1.1",
      totals: { versions: 3, ok: 1, stale: 1, missing: 0, error: 1 },
      versions: [
        row("nm000901", { kind: "ok", schema_version: "1.1" }),
        row("nm000902", { kind: "stale", schema_version: "1.0" }),
        row("nm000903", { kind: "error", status: 0, message: "S3 503" }),
      ],
    });
    expect(outputs.drift).toBe("2");
    expect(outputs.corrupt).toBe("0");
    expect(outputs.body).toContain("- corrupt: **0**");
    expect(outputs.body).not.toContain("### Corrupt summary.json");
    expect(outputs.body).toContain("### Fix");
    expect(outputs.body).toContain("nemar admin fleet summary check --apply --yes");
  });

  test("a clean report has no drift", async () => {
    const outputs = await runBoth("clean", {
      generated_at: "2026-12-02T00:00:00Z",
      target_schema: "1.1",
      totals: { versions: 1, ok: 1, stale: 0, missing: 0, corrupt: 0, error: 0 },
      versions: [row("nm000901", { kind: "ok", schema_version: "1.1" })],
    });
    expect(outputs.drift).toBe("0");
  });
});

describe("check-summary-drift: error kinds and the re-probe (#632)", () => {
  const KINDS_ZERO = {
    error_permission: 0,
    error_transport: 0,
    error_upstream: 0,
    error_timeout: 0,
    error_invalid: 0,
  };
  const OK = row("nm000901", { kind: "ok", schema_version: "1.1" });
  const failed = (id: string, error_kind: string, status: number) =>
    row(id, { kind: "error", error_kind, status, message: `probe ${error_kind}` });

  test("a permission majority sets majority_permission, with the kinds in the body", async () => {
    const outputs = await runBoth("permission-majority", {
      generated_at: "2026-12-04T00:00:00Z",
      target_schema: "1.1",
      totals: {
        versions: 4,
        ok: 1,
        stale: 0,
        missing: 0,
        corrupt: 0,
        error: 3,
        ...KINDS_ZERO,
        error_permission: 2,
        error_transport: 1,
      },
      versions: [
        OK,
        failed("nm000902", "permission", 403),
        failed("nm000903", "permission", 403),
        failed("nm000904", "transport", 0),
      ],
    });
    expect(outputs.majority_permission).toBe("true");
    expect(outputs.majority_count).toBe("2");
    expect(outputs.majority_basis).toBe("permission");
    expect(outputs.error_permission).toBe("2");
    expect(outputs.error_transport).toBe("1");
    expect(outputs.body).toContain(
      "  - permission **2**, transport **1**, upstream 5xx **0**, timeout **0**, invalid **0**",
    );
    expect(outputs.body).toContain(
      "| nm000902 | 1.0.0 | error | permission, HTTP 403: probe permission |",
    );
  });

  test("a transport majority is not a permission majority, though every probe failed", async () => {
    const outputs = await runBoth("transport-majority", {
      generated_at: "2026-12-04T00:00:00Z",
      target_schema: "1.1",
      totals: {
        versions: 4,
        ok: 0,
        stale: 0,
        missing: 0,
        corrupt: 0,
        error: 4,
        ...KINDS_ZERO,
        error_transport: 3,
        error_upstream: 1,
      },
      versions: [
        failed("nm000901", "transport", 0),
        failed("nm000902", "transport", 0),
        failed("nm000903", "transport", 0),
        failed("nm000904", "upstream_5xx", 503),
      ],
    });
    // The old rule would have paged; it is still reported, but it no longer decides.
    expect(outputs.majority_errored).toBe("true");
    expect(outputs.majority_permission).toBe("false");
    expect(outputs.majority_count).toBe("0");
    expect(outputs.drift).toBe("4");
  });

  test("a report without the kinds falls back to the old majority_errored rule", async () => {
    const base = {
      generated_at: "2026-12-04T00:00:00Z",
      target_schema: "1.1",
      versions: [OK],
    };
    const errored = await runBoth("older-majority", {
      ...base,
      totals: { versions: 4, ok: 1, stale: 0, missing: 0, corrupt: 0, error: 3 },
    });
    expect(errored.majority_permission).toBe("true");
    expect(errored.majority_count).toBe("3");
    expect(errored.majority_basis).toBe("error");
    expect(errored.error_permission).toBe("");
    expect(errored.body).not.toContain("upstream 5xx");

    const minority = await runBoth("older-minority", {
      ...base,
      totals: { versions: 4, ok: 3, stale: 0, missing: 0, corrupt: 0, error: 1 },
    });
    expect(minority.majority_permission).toBe("false");
  });

  test("the drift check uses the production environment and confirms a permission majority", () => {
    const doc = parse(readFileSync(WORKFLOW, "utf8")) as {
      jobs: Record<
        string,
        {
          environment?: string;
          "timeout-minutes"?: number;
          steps: (Step & { name: string; if?: string })[];
        }
      >;
    };
    const job = doc.jobs.check;
    expect(job.environment).toBe("production");
    const step = (name: string) => {
      const found = job.steps.find((s) => s.name === name);
      expect(found, `no step ${name}`).toBeDefined();
      return found as Step & { if?: string };
    };
    const fetch = step("Fetch coverage report");
    const reprobe = step("Re-probe after 15 minutes");
    const drift = step("Open / update drift issue");
    const p1 = step("Open / update probe-broken issue");

    // The re-probe runs only after a first-probe permission majority, and waits 15 minutes.
    expect(reprobe.id).toBe("reprobe");
    expect(reprobe.if).toBe(
      "fromJSON(steps.fetch.outputs.drift) > 0 && steps.fetch.outputs.majority_permission == 'true'",
    );
    expect(reprobe.run).toContain(`sleep "$REPROBE_DELAY_SECONDS"`);
    expect((reprobe as { env?: Record<string, unknown> }).env?.REPROBE_DELAY_SECONDS).toBe(900);
    // Both reports go through the one parser the fetch step writes.
    expect(fetch.run).toContain(`python3 "$RUNNER_TEMP/parse-coverage.py" /tmp/coverage.json`);
    expect(reprobe.run).toContain(
      `python3 "$RUNNER_TEMP/parse-coverage.py" /tmp/coverage-reprobe.json`,
    );
    // The second fetch is the first's curl form: same URL, header and cap.
    const curlOf = (run = "") =>
      /curl -s -o \S+ -w "%\{http_code\}" \\\n([\s\S]*?--max-time 60\))/.exec(run)?.[1];
    expect(curlOf(reprobe.run)).toBeDefined();
    expect(curlOf(reprobe.run)).toBe(curlOf(fetch.run));
    // The admin key is used only in the Authorization header, never echoed.
    for (const s of [fetch, reprobe]) {
      const uses = (s.run ?? "").split("\n").filter((l) => l.includes("ADMIN_API_KEY"));
      expect(uses.map((l) => l.trim())).toEqual([`-H "Authorization: Bearer $ADMIN_API_KEY" \\`]);
    }

    // The P1 reads the RE-PROBE's verdict; majority_errored decides nothing any more.
    expect(p1.if).toBe(
      "fromJSON(steps.fetch.outputs.drift) > 0 && steps.reprobe.outputs.majority_permission == 'true'",
    );
    // `!cancelled()`: a re-probe step that failed must not skip the drift issue and its note;
    // a cancelled run must not file it.
    expect(drift.if).toBe(
      "!cancelled() && fromJSON(steps.fetch.outputs.drift) > 0 && steps.reprobe.outputs.majority_permission != 'true'",
    );
    expect(step("Build re-probe note").if).toBe(
      "!cancelled() && fromJSON(steps.fetch.outputs.drift) > 0 && steps.fetch.outputs.majority_permission == 'true' && steps.reprobe.outputs.majority_permission != 'true'",
    );
    // Its body states both counts.
    expect(p1.run).toContain("${FIRST_COUNT}/${VERSIONS} on the first probe");
    expect(p1.run).toContain("${REPROBE_COUNT}/${REPROBE_VERSIONS} on the re-probe");

    // The job's cap covers the 15-minute sleep with room for the rest.
    expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(25);
  });
});

describe("check-summary-drift: the fetch, re-probe and note blocks under bash -e (#632)", () => {
  // The steps' real `run:` blocks, run as the runner runs them (`bash -eo pipefail`) against a
  // loopback coverage endpoint: `${{ env.PROD_API_URL }}` points at the stand-in, `/tmp/` at a
  // scratch directory, and each step's `${{ steps.X.outputs.Y }}` env comes from the outputs
  // of the blocks run before it. No `gh` call runs; the P1 and drift steps' conditions are
  // pinned in full above, so what decides them is the outputs checked here.
  type RunStep = Step & { name: string; env?: Record<string, unknown> };
  const doc = parse(readFileSync(WORKFLOW, "utf8")) as {
    jobs: Record<string, { steps: RunStep[] }>;
  };
  const steps = Object.values(doc.jobs).flatMap((j) => j.steps);
  const byId = (id: string) => steps.find((s) => s.id === id) as RunStep;
  const KEY = "dummy-admin-key-for-the-test";

  const PERMISSION_MAJORITY = JSON.stringify({
    generated_at: "2026-12-04T00:00:00Z",
    target_schema: "1.1",
    totals: {
      versions: 2,
      ok: 0,
      stale: 0,
      missing: 0,
      corrupt: 0,
      error: 2,
      error_permission: 2,
      error_transport: 0,
      error_upstream: 0,
      error_timeout: 0,
      error_invalid: 0,
    },
    versions: [],
  });

  /** What the stand-in answers, one entry per request, in order. */
  let answers: (() => Response)[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let closedOrigin = "";
  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => (answers.shift() ?? (() => new Response("unexpected", { status: 599 })))(),
    });
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    closedOrigin = probe.url.origin;
    probe.stop(true);
  });
  afterAll(() => server.stop(true));

  /** Run one step's block; returns its GITHUB_OUTPUT, stdout and stderr. */
  async function runStep(
    step: RunStep,
    dir: string,
    origin: string,
    outputs: Record<string, Record<string, string>>,
  ) {
    const outputFile = join(dir, `${step.id}.out`);
    writeFileSync(outputFile, "");
    const script = (step.run ?? "")
      .replaceAll("${{ env.PROD_API_URL }}", origin)
      .replaceAll("/tmp/", `${dir}/`);
    expect(script, "an unresolved expression in the block").not.toContain("${{");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: dir,
    };
    for (const [k, v] of Object.entries(step.env ?? {})) {
      const ref = /^\$\{\{ steps\.(\w+)\.outputs\.(\w+) \}\}$/.exec(String(v));
      if (ref) env[k] = outputs[ref[1]]?.[ref[2]] ?? "";
      else if (String(v).includes("secrets.")) env[k] = KEY;
      else env[k] = String(v);
    }
    if (step.id === "reprobe") env.REPROBE_DELAY_SECONDS = "0";
    const proc = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    expect(stdout + stderr).not.toContain(KEY);
    outputs[step.id ?? ""] = parseOutputs(readFileSync(outputFile, "utf8"));
    return outputs[step.id ?? ""];
  }

  let n = 0;
  async function scenario(reprobeAnswer: (() => Response) | "closed") {
    const dir = join(work, `bash-${n++}`);
    mkdirSync(dir);
    const outputs: Record<string, Record<string, string>> = {};
    answers = [() => new Response(PERMISSION_MAJORITY)];
    const fetched = await runStep(byId("fetch"), dir, server.url.origin, outputs);
    expect(fetched.majority_permission).toBe("true");
    expect(fetched.drift).toBe("2");
    answers = reprobeAnswer === "closed" ? [] : [reprobeAnswer];
    const origin = reprobeAnswer === "closed" ? closedOrigin : server.url.origin;
    await runStep(byId("reprobe"), dir, origin, outputs);
    await runStep(byId("reprobe_note"), dir, origin, outputs);
    return outputs;
  }

  test.each([
    ["a 503", () => new Response("busy", { status: 503 }), "re-probe returned HTTP 503"],
    ["a malformed body", () => new Response("<html>not json"), "coverage payload malformed"],
  ] as const)("a re-probe answering %s yields no P1 and a P2 note", async (_, answer, why) => {
    const outputs = await scenario(answer);
    expect(outputs.reprobe.majority_permission).not.toBe("true");
    expect(outputs.reprobe.fetch_error).toContain(why);
    expect(outputs.reprobe_note.note).toContain("Permission failures on the first probe: 2/2.");
    expect(outputs.reprobe_note.note).toContain("could not be read");
    expect(outputs.reprobe_note.note).toContain(why);
  });

  test("a re-probe that cannot connect (000) yields no P1 and a P2 note", async () => {
    const outputs = await scenario("closed");
    expect(outputs.reprobe.majority_permission).not.toBe("true");
    expect(outputs.reprobe.fetch_error).toBe("re-probe returned HTTP 000");
    expect(outputs.reprobe_note.note).toContain("could not be read (re-probe returned HTTP 000)");
  });

  test("a re-probe that confirms the majority is the P1's trigger", async () => {
    const outputs = await scenario(() => new Response(PERMISSION_MAJORITY));
    expect(outputs.reprobe.majority_permission).toBe("true");
    expect(outputs.reprobe.majority_count).toBe("2");
  });

  test("a first fetch that cannot connect still writes outputs: report broken, no drift", async () => {
    const dir = join(work, "bash-closed-fetch");
    mkdirSync(dir);
    const outputs: Record<string, Record<string, string>> = {};
    const fetched = await runStep(byId("fetch"), dir, closedOrigin, outputs);
    expect(fetched.drift).toBe("-1");
    expect(fetched.majority_permission).toBe("false");
    expect(fetched.fetch_error).toBe("Coverage endpoint returned HTTP 000");
  });
});
