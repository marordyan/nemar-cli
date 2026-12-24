/**
 * Properties of the compute gateway's SOURCE that a run cannot prove (epic #2005 phase A5, #2010;
 * ADR 0118, round 1 of the review of PR #2041), on the syntax tree like `neurobagel-source-scan.test.ts`
 * (`helpers/ts-scan.ts`), each shown to FIRE by a planted violation laid over a scratch copy:
 *
 *  1. A TOKEN IS COMPARED IN CONSTANT TIME. `verifyComputeToken` ends in `timingSafeEqual(token,
 *     expected)`; nothing in it compares either with `===`, `!==`, `==` or `!=`. A run cannot tell the two
 *     apart: both answer true for the same token. (MUTATION: write `token === expected`.)
 *  2. THE COMPUTE SWITCH HAS AN EXACT LIST OF READERS. `computeEnabled(` is called by `submitLeased`
 *     (the one place that refuses to put a job on a cluster), by `createJob` (the one place that refuses a
 *     new hold, ADR 0118 amendment of 2026-11-22), and by `computeStatus` (which only REPORTS it), with the
 *     later readers the test names. `dispatchRunnerEligible` refuses new runner queue work with compute
 *     off, and `pipelineDryRunConfig` only reports the switch. Nowhere else, and never by a reference
 *     that is not a call and never as `.COMPUTE_ENABLED`: a switch
 *     read in `applyTapisJob`'s terminal path would strand a running job's settlement the moment compute
 *     was turned off. The behaviour twin is `compute-lifecycle-money.test.ts`: a job that ends with
 *     compute off is settled. (MUTATION: call `computeEnabled(env)` in `commitTerminal`.)
 *  3. Only dispatchPipelineJob creates first-party jobs. The source is a fixed literal and no SQL
 *     updates it. Only the three designated INSERT statements can create a job row.
 *     The behavior twin is `compute-jobs-submit.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import ts from "typescript";
import {
  SRC,
  type Tree,
  createTree,
  foldString,
  foldedStrings,
  parse,
  rel,
} from "./helpers/ts-scan";

const real = createTree();
const COMPARISONS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** The body of the function (or arrow) declared with `name` in `sf`, or null. */
function functionNamed(sf: ts.SourceFile, name: string): ts.Node | null {
  let found: ts.Node | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined
    ) {
      found = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The text of every comparison inside `node` that has one of `names` as an operand. */
function comparisonsOf(node: ts.Node, names: string[]): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isBinaryExpression(n) &&
      COMPARISONS.has(n.operatorToken.kind) &&
      [n.left, n.right].some((side) => ts.isIdentifier(side) && names.includes(side.text))
    ) {
      out.push(n.getText());
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/** The calls of `callee` inside `node`, as their argument texts. */
function callsOf(node: ts.Node, callee: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === callee) {
      out.push(n.arguments.map((a) => a.getText()).join(", "));
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

const TOKENS = join(SRC, "services/compute-tokens.ts");

function tokenFindings(tree: Tree) {
  const sf = parse(tree, TOKENS);
  const verify = functionNamed(sf, "verifyComputeToken");
  if (verify === null) throw new Error("verifyComputeToken is not in compute-tokens.ts");
  return {
    safeCalls: callsOf(verify, "timingSafeEqual"),
    comparisons: comparisonsOf(verify, ["token", "expected"]),
    imported: sf.statements.some(
      (s) =>
        ts.isImportDeclaration(s) &&
        ts.isStringLiteral(s.moduleSpecifier) &&
        s.moduleSpecifier.text === "../lib/constant-time.js" &&
        s.getText().includes("timingSafeEqual"),
    ),
  };
}

describe("a compute token is compared in constant time", () => {
  test("verifyComputeToken calls timingSafeEqual(token, expected), imported from the shared helper, and compares neither with an operator", () => {
    const found = tokenFindings(real);
    expect(found.imported).toBe(true);
    expect(found.safeCalls).toEqual(["token, expected"]);
    expect(found.comparisons).toEqual([]);
  });

  test("the scan FIRES: a `===` compare, and a missing helper call, are both found", () => {
    const text = real.read(TOKENS) as string;
    const planted = createTree({
      "services/compute-tokens.ts": text.replace(
        "return timingSafeEqual(token, expected);",
        "return token === expected;",
      ),
    });
    expect(text).toContain("return timingSafeEqual(token, expected);");
    const found = tokenFindings(planted);
    expect(found.safeCalls).toEqual([]);
    expect(found.comparisons).toEqual(["token === expected"]);
  }, 60_000);
});

/** Every `computeEnabled(` call under `backend/src`, as `<file>:<enclosing function>`, and every other mention. */
function switchFindings(tree: Tree) {
  const calls: string[] = [];
  const otherMentions: string[] = [];
  for (const file of tree.walk(SRC)) {
    if (file.endsWith("services/compute-switches.ts")) continue;
    const sf = parse(tree, file);
    const visit = (node: ts.Node, enclosing: string) => {
      let here = enclosing;
      if (ts.isFunctionDeclaration(node) && node.name !== undefined) here = node.name.text;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        here = node.name.text;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === "computeEnabled") calls.push(`${rel(file)}:${here}`);
      } else if (
        ts.isIdentifier(node) &&
        node.text === "computeEnabled" &&
        !ts.isImportSpecifier(node.parent) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      ) {
        otherMentions.push(`${rel(file)}:${here}`);
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "COMPUTE_ENABLED") {
        otherMentions.push(`${rel(file)}:${here}:.COMPUTE_ENABLED`);
      }
      ts.forEachChild(node, (child) => visit(child, here));
    };
    visit(sf, "<module>");
  }
  return { calls: calls.sort(), otherMentions: otherMentions.sort() };
}

describe("the compute switch is read only by its designated callers", () => {
  // The lifecycle gates in ONE place, `submitLeased`: a job already on a cluster is never stranded by
  // turning compute off. Phase A6 (#2011) adds the reads that stop NEW pipeline work being started with
  // compute off, each before anything is written: the dispatch refuses before it claims a stamp or takes
  // a hold (a hold taken with compute off would sit on a job `submitLeased` would then refuse to submit),
  // the admin route refuses a live run with `compute_disabled`, and `pipelineDryRunConfig` only reports
  // the switch. `dispatchRunnerEligible` refuses new runner queue work while compute is off.
  // Phase A7 (#2012) adds the tenant sweep: it cancels jobs in the tenant and charges the partner pool, so
  // it acts only while the owner has switched compute on, and refuses before it lists anything. It moves
  // no job that is bound to a row (a job a row owns is left alone), but it does cancel a duplicate of a
  // NEMAR job and a job nobody reserved. Nothing that moves a job a row already owns reads it.
  // The amendment of 2026-11-22 adds `createJob`: the one function that takes a hold refuses with compute
  // off, before it reads or writes anything, for every source (a person, a partner, a pipeline, a runner),
  // so the switch stops new holds as well as submits. It moves no existing job.
  // ADR 0134 (epic #2324 phase 2) adds the job-token progress route: with compute off it refuses a NEW
  // progress report (503 `compute_disabled`), after the token door and before it reads or writes anything.
  // It is a report, not a lifecycle move: refusing it moves no job, strands nothing on a cluster, and the
  // run's counts are reconciled from its recordings table when it ends, whatever the switch says.
  // The review of #2578 adds `submitPersonJob` and `reserveHold`: each reads it only to ORDER its refusals,
  // so a new Tapis job on a Worker with no Tapis is `tapis_unconfigured` while compute is on and still
  // `compute_disabled` (from `createJob`) while it is off. Neither moves or writes anything on either word.
  // #2080 and #2090 add `computeOpenState`, a non-gating reader: it only REPORTS the switch as
  // `submissions_open` on `GET /compute/me` and the public `GET /compute/open`, and refuses nothing.
  test("only submitLeased gates the lifecycle on it; createJob refuses new holds, the pipeline dispatch, runner queue, and admin route refuse new work, the progress route refuses new reports, the tenant sweep acts only while it is on, the status, open state, and pipeline dry-run configuration only report it, the person submit and the partner reserve read it only to order their refusals, and nothing else reads it", () => {
    expect(switchFindings(real)).toEqual({
      calls: [
        "routes/admin/compute-pipeline.ts:registerComputePipelineAdminRoutes",
        "routes/callbacks/compute-job-callbacks.ts:registerComputeJobCallbackRoutes",
        "services/compute-jobs.ts:createJob",
        "services/compute-lifecycle.ts:submitLeased",
        "services/compute-partner.ts:reserveHold",
        "services/compute-pipeline-runner-queue.ts:dispatchRunnerEligible",
        // Eligible Tapis dispatch refuses new work with compute off before it resolves the promoted release.
        "services/compute-pipeline.ts:dispatchEligible",
        "services/compute-pipeline.ts:dispatchPipelineJob",
        "services/compute-pipeline.ts:pipelineDryRunConfig",
        "services/compute-status.ts:computeStatus",
        "services/compute-submit.ts:submitPersonJob",
        "services/compute-tenant-sweep.ts:sweepTenantJobs",
        "services/compute-user-reads.ts:computeOpenState",
      ],
      otherMentions: [],
    });
  });

  test("the scan FIRES: a read in the terminal commit, an alias and a direct variable read are each found", () => {
    const lifecycle = real.read(join(SRC, "services/compute-lifecycle.ts")) as string;
    const needle = "async function commitTerminal(";
    expect(lifecycle).toContain(needle);
    const planted = createTree({
      "services/compute-lifecycle.ts": lifecycle
        .replace(
          needle,
          `const aliased = computeEnabled;\nconst direct = (env: Bindings) => env.COMPUTE_ENABLED;\n${needle}`,
        )
        .replace(
          "const db = env.DB;\n  const gate = { sql: SETTLEMENT_GATE_SQL, binds: [job.id, plan.to] };",
          "const db = env.DB;\n  if (!computeEnabled(env)) return false;\n  const gate = { sql: SETTLEMENT_GATE_SQL, binds: [job.id, plan.to] };",
        ),
    });
    const found = switchFindings(planted);
    expect(found.calls).toContain("services/compute-lifecycle.ts:commitTerminal");
    expect(found.otherMentions).toEqual([
      "services/compute-lifecycle.ts:<module>",
      "services/compute-lifecycle.ts:direct:.COMPUTE_ENABLED",
    ]);
  }, 60_000);
});

const SUBMIT = "services/compute-submit.ts";
const PIPELINE = "services/compute-pipeline.ts";
const JOB_INSERTS = new Map([
  ["services/compute-jobs.ts", ["JOB_INSERT_SQL", "RUNNER_JOB_INSERT_SQL"]],
  ["services/compute-tenant-sweep.ts", ["INSERT_UNRESERVED_SQL"]],
]);

/** Follow the local constant used by the person's submit and idempotent replay. */
function localInput(body: ts.Block | undefined, name: string): ts.Expression | undefined {
  for (const statement of body?.statements ?? []) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    ) {
      continue;
    }
    const declaration = statement.declarationList.declarations.find(
      (d) => ts.isIdentifier(d.name) && d.name.text === name,
    );
    if (declaration) return declaration.initializer;
  }
}

function sourceLiteral(input: ts.Expression | undefined): string | null {
  if (!input || !ts.isObjectLiteralExpression(input)) return null;
  // A spread or computed key could overwrite the explicit source.
  if (
    input.properties.some(
      (p) => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)),
    )
  ) {
    return null;
  }
  const sources = input.properties.filter(
    (p) =>
      p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "source",
  );
  const [source] = sources;
  if (sources.length !== 1 || !source || !ts.isPropertyAssignment(source)) return null;
  const initializer = source.initializer;
  const value =
    ts.isAsExpression(initializer) && initializer.type.getText() === "const"
      ? initializer.expression
      : initializer;
  return ts.isStringLiteral(value) ? value.text : null;
}

function sourceFindings(tree: Tree): string[] {
  const findings: string[] = [];
  for (const file of tree.walk(SRC)) {
    const path = rel(file);
    const sf = parse(tree, file);
    const visit = (node: ts.Node, enclosing?: ts.FunctionDeclaration) => {
      const here = ts.isFunctionDeclaration(node) ? node : enclosing;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const callee = node.expression.text;
        const input = node.arguments[1];
        const replay = path === SUBMIT && callee === "replayOf";
        // replayOf forwards its second parameter. Scan every call to replayOf at its origin.
        const forwarded =
          path === SUBMIT &&
          here?.name?.text === "replayOf" &&
          input !== undefined &&
          ts.isIdentifier(input) &&
          input.text === here.parameters[1]?.name.getText();
        if (replay || (callee === "createJob" && !forwarded)) {
          const object =
            input && ts.isIdentifier(input) ? localInput(here?.body, input.text) : input;
          const source = sourceLiteral(object);
          const location = `${path}:${here?.name?.text ?? "<module>"}`;
          if (source === null) findings.push(`${location}: source must be a string literal`);
          if (
            source === "pipeline" &&
            (path !== PIPELINE || here?.name?.text !== "dispatchPipelineJob")
          ) {
            findings.push(`${location}: pipeline source outside dispatchPipelineJob`);
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, here));
    };
    visit(sf);

    // Exempt one occurrence per designated top-level declaration. A copy elsewhere still counts.
    const insertNames = JOB_INSERTS.get(path) ?? [];
    const approvedInserts = sf.statements.flatMap((statement) =>
      ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.flatMap(({ name, initializer }) =>
            initializer && ts.isIdentifier(name) && insertNames.includes(name.text)
              ? [foldString(initializer)]
              : [],
          )
        : [],
    );
    for (const sql of foldedStrings(sf)) {
      for (const [, assignments] of sql.matchAll(
        /\bUPDATE\s+compute_jobs\b(?:\s+(?:AS\s+)?\w+)?\s+SET\b((?:(?!\bWHERE\b|;)[\s\S])*)/gi,
      )) {
        if (/(?:^|,)\s*source\s*=/i.test(assignments ?? "")) {
          findings.push(`${path}: SQL updates compute_jobs.source`);
        }
      }
      if (
        /\bINSERT\s+INTO\s+compute_jobs\b[^;]*\bDO\s+UPDATE\s+SET\b[^;]*\bsource\s*=/i.test(sql)
      ) {
        findings.push(`${path}: SQL upsert updates compute_jobs.source`);
      }
      if (/\bINSERT\s+INTO\s+compute_jobs\b/i.test(sql)) {
        const approved = approvedInserts.indexOf(sql);
        if (approved === -1)
          findings.push(`${path}: SQL inserts into compute_jobs outside the designated statements`);
        else approvedInserts.splice(approved, 1);
      }
    }
  }
  return findings;
}

describe("the compute job's source is fixed by its creator", () => {
  test("only dispatchPipelineJob can create first-party jobs and no SQL changes a job's source", () => {
    expect(sourceFindings(real)).toEqual([]);
  }, 60_000);

  test("the scan finds a request-supplied source, a pipeline source in a partner call and a source UPDATE", () => {
    const text = real.read(join(SRC, SUBMIT)) as string;
    const dynamic = text.replace('source: "cli" as const', "source: body.source as never");
    expect(dynamic).not.toBe(text);
    const partner = "services/compute-partner.ts";
    const partnerText = real.read(join(SRC, partner)) as string;
    const firstParty = partnerText.replace('source: "partner",', 'source: "pipeline",');
    expect(firstParty).not.toBe(partnerText);
    const planted = createTree({
      [SUBMIT]: dynamic,
      [partner]: firstParty,
      "services/planted-source-update.ts":
        "const sql = `UPDATE compute_jobs SET source = 'pipeline'`;",
    });
    const findings = sourceFindings(planted);
    expect(findings).toContain(`${SUBMIT}:submitPersonJob: source must be a string literal`);
    expect(findings).toContain(
      `${partner}:createReservation: pipeline source outside dispatchPipelineJob`,
    );
    expect(findings).toContain(
      "services/planted-source-update.ts: SQL updates compute_jobs.source",
    );
  }, 60_000);

  const jobs = "services/compute-jobs.ts";
  const sqlCases = [
    {
      name: "an aliased UPDATE",
      path: "services/planted-aliased-update.ts",
      code: "const sql = `UPDATE compute_jobs AS j SET source = 'pipeline' WHERE j.id = ?`;",
      finding: "SQL updates compute_jobs.source",
    },
    {
      name: "an upsert inside a designated INSERT",
      path: jobs,
      code: "export const JOB_INSERT_SQL = `INSERT INTO compute_jobs(id, source) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET source = excluded.source`;",
      finding: "SQL upsert updates compute_jobs.source",
    },
    {
      name: "a stray INSERT assembled from strings",
      path: jobs,
      code: "const sql = 'INSERT INTO compute_' + 'jobs(id, source) VALUES (?, ?)';",
      finding: "SQL inserts into compute_jobs outside the designated statements",
    },
  ];
  for (const { name, path, code, finding } of sqlCases) {
    test(`the source scan catches ${name}`, () => {
      expect(sourceFindings(createTree({ [path]: code }))).toEqual([`${path}: ${finding}`]);
    }, 60_000);
  }
});
