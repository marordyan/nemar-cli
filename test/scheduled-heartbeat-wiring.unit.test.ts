/**
 * The Worker half of the heartbeat ledger's class guard (the ADR "Every scheduled job reports to one
 * heartbeat ledger"): a job is not added to `scheduled()` without `beat` and a registry entry for the
 * trigger that runs it.
 *
 * Read from the real `backend/src/index.ts` with the TypeScript parser, so a comment or a string that
 * mentions `ctx.waitUntil(` is not a call. `scheduled()` is split into regions: each early-return branch
 * `if (event.cron === CONSTANT)` runs the tick `BRANCH_TICKS` names for its constant, and everything
 * outside such a branch falls through to the daily tick. Then:
 *  - every `ctx.waitUntil(` takes `beat("<id>", () => job(...))`, optionally followed by the job's own
 *    `.then`, `.catch` and `.finally`, and the work is the RAW job call (a `.catch` inside the work would
 *    record every failure as `ok`);
 *  - other references to `waitUntil`, including bound and destructured aliases, fail at the reference;
 *  - each id is registered for its region's tick, and every Worker job entry of each tick is used
 *    exactly once;
 *  - a branch on `event.cron` with no tick here, one that does not end in `return`, or a read of
 *    `event.cron` in any other shape fails, so a new trigger's branch is one table entry away.
 * The one exemption: the neurobagel reconcile hands the job a callback, `(work) => ctx.waitUntil(work)`,
 * whose `waitUntil` is the job's own. The callback must be the second argument of
 * `runNeurobagelReconcileCron` in the work of `beat("neurobagel-reconcile", ...)`.
 * Each failure names its line and the id when available.
 *
 * What it does not prove: that a job runs, or that `beat` records it. `backend/test/heartbeat.test.ts`
 * drives `worker.scheduled` for that.
 *
 * MUTATIONS (each fails a case below, the in-memory ones by construction): drop `beat` from a 30-minute
 * site; add a stray `ctx.waitUntil(somethingNew(env))` or alias; add a branch on a new cron constant;
 * give a daily site a 30-minute id; move a `.catch` inside the work; map MESH_SYNC_CRON to the daily tick.
 *
 * CI TIER: unit-pure. Offline: it reads files from disk and runs nothing.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import {
  HEARTBEAT_REGISTRY,
  type WorkerTick,
  triggerEntryFor,
  workerJobIds,
} from "../backend/src/services/heartbeat-registry";

const ROOT = new URL("..", import.meta.url).pathname;
const INDEX = join(ROOT, "backend/src/index.ts");

/** Each early-return branch's cron constant and the tick it runs. A new trigger's branch is one entry. */
const BRANCH_TICKS: Readonly<Record<string, WorkerTick>> = {
  MESH_SYNC_CRON: "mesh",
  HELD_IMPORT_SWEEP_CRON: "import-release",
  RUNNER_FEED_CRON: "runner-feed",
  AVAILABILITY_REPORT_SWEEP_CRON: "availability-report",
  AUTO_IMPORT_CRON: "30m",
};
/** The tick of everything outside a branch. */
const FALLTHROUGH_TICK: WorkerTick = "daily";

/** A promise method a call site may chain after `beat(...)`. */
const CHAINED = new Set(["then", "catch", "finally"]);

interface Site {
  line: number;
  tick: WorkerTick;
  id: string;
}

interface Scan {
  sites: Site[];
  /** Lines of the exempt `ctx.waitUntil(work)` calls. */
  exempt: number[];
  /** The branches found, by constant. */
  branches: { constant: string; line: number }[];
  problems: string[];
}

function scheduledMethod(sf: ts.SourceFile): ts.MethodDeclaration {
  const found: ts.MethodDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isMethodDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "scheduled" &&
      node.body
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (found.length !== 1) throw new Error(`expected one scheduled() method, found ${found.length}`);
  return found[0] as ts.MethodDeclaration;
}

const isEventCron = (node: ts.Node): boolean =>
  ts.isPropertyAccessExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "event" &&
  node.name.text === "cron";

/** The constant of `event.cron === CONSTANT`, or null for any other condition. */
function branchConstant(condition: ts.Expression): string | null {
  if (
    ts.isBinaryExpression(condition) &&
    condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    isEventCron(condition.left) &&
    ts.isIdentifier(condition.right)
  ) {
    return condition.right.text;
  }
  return null;
}

/** `beat(...)` at the root of a chain of `.then`, `.catch` and `.finally`, or null. */
function chainRoot(expr: ts.Expression): ts.Expression {
  let node = expr;
  while (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    CHAINED.has(node.expression.name.text)
  ) {
    node = node.expression.expression;
  }
  return node;
}

const isBeatCall = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "beat";

/** The direct `ctx.waitUntil(...)` call that owns this name, if any. */
function directWaitUntil(name: ts.Node): ts.CallExpression | null {
  const access = name.parent;
  if (
    !ts.isPropertyAccessExpression(access) ||
    access.name !== name ||
    access.questionDotToken ||
    !ts.isIdentifier(access.expression) ||
    access.expression.text !== "ctx"
  ) {
    return null;
  }
  const call = access.parent;
  return ts.isCallExpression(call) && call.expression === access && !call.questionDotToken
    ? call
    : null;
}

/** The reconcile job alone hands its own work to the context through this callback. */
function isExempt(call: ts.CallExpression): boolean {
  const [arg] = call.arguments;
  if (call.arguments.length !== 1 || !arg || !ts.isIdentifier(arg)) return false;
  const arrow = call.parent;
  if (!ts.isArrowFunction(arrow) || arrow.body !== call) return false;
  const [param] = arrow.parameters;
  if (
    arrow.parameters.length !== 1 ||
    !param ||
    !ts.isIdentifier(param.name) ||
    param.name.text !== arg.text
  )
    return false;
  const job = arrow.parent;
  if (
    !ts.isCallExpression(job) ||
    !ts.isIdentifier(job.expression) ||
    job.expression.text !== "runNeurobagelReconcileCron" ||
    job.arguments[1] !== arrow
  ) {
    return false;
  }
  const work = job.parent;
  if (!ts.isArrowFunction(work) || work.body !== job) return false;
  const beat = work.parent;
  if (!isBeatCall(beat) || beat.arguments[1] !== work) return false;
  const [id] = beat.arguments;
  return !!id && ts.isStringLiteral(id) && id.text === "neurobagel-reconcile";
}

/** Splits `scheduled()` in `source` into regions and reads every `ctx.waitUntil` site. */
function scan(source: string): Scan {
  const sf = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const result: Scan = { sites: [], exempt: [], branches: [], problems: [] };
  const recordBeatChain = (expr: ts.Expression, line: number, tick: WorkerTick, opener: string) => {
    const links: ts.CallExpression[] = [];
    let root = expr;
    while (
      ts.isCallExpression(root) &&
      ts.isPropertyAccessExpression(root.expression) &&
      CHAINED.has(root.expression.name.text)
    ) {
      links.push(root);
      root = root.expression.expression;
    }
    const [idArg, work] = isBeatCall(root) ? root.arguments : [];
    if (!isBeatCall(root) || root.arguments.length !== 2 || !idArg || !work) {
      result.problems.push(`line ${line}: ${opener} does not take beat("<id>", () => job)`);
      return;
    }
    if (!ts.isStringLiteral(idArg)) {
      result.problems.push(`line ${line}: beat's id is not a string literal`);
    } else {
      const id = idArg.text;
      result.sites.push({ line, tick, id });
      const body = ts.isArrowFunction(work) ? work.body : null;
      if (
        !body ||
        !ts.isCallExpression(body) ||
        (ts.isPropertyAccessExpression(body.expression) && CHAINED.has(body.expression.name.text))
      ) {
        result.problems.push(
          `line ${line}: beat("${id}")'s work is not the raw job call (\`() => job(...)\`, nothing chained inside)`,
        );
      }
    }
    for (const link of links.reverse()) {
      for (const cb of link.arguments) {
        if (
          ts.isArrowFunction(cb) &&
          cb.parameters.length === 0 &&
          !ts.isBlock(cb.body) &&
          isBeatCall(chainRoot(cb.body))
        ) {
          recordBeatChain(cb.body, lineOf(cb.body), tick, "chained step");
        }
      }
    }
  };

  const conditions = new Set<ts.Node>();

  const visit = (node: ts.Node, tick: WorkerTick) => {
    if (ts.isIfStatement(node)) {
      const constant = branchConstant(node.expression);
      if (constant !== null) {
        conditions.add(node.expression);
        result.branches.push({ constant, line: lineOf(node) });
        const branchTick = BRANCH_TICKS[constant];
        if (!branchTick) {
          result.problems.push(
            `line ${lineOf(node)}: the branch on event.cron === ${constant} has no tick in BRANCH_TICKS`,
          );
        }
        const last = ts.isBlock(node.thenStatement) ? node.thenStatement.statements.at(-1) : null;
        if (!last || !ts.isReturnStatement(last) || node.elseStatement) {
          result.problems.push(
            `line ${lineOf(node)}: the branch on event.cron === ${constant} must end in return and have no else`,
          );
        }
        visit(node.expression, tick);
        visit(node.thenStatement, branchTick ?? tick);
        if (node.elseStatement) visit(node.elseStatement, tick);
        return;
      }
    }
    if (isEventCron(node) && !(node.parent && conditions.has(node.parent))) {
      result.problems.push(
        `line ${lineOf(node)}: event.cron is read outside an \`if (event.cron === CONSTANT)\` branch`,
      );
    }
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "waitUntil") {
      const call = directWaitUntil(node);
      if (!call) {
        result.problems.push(`line ${lineOf(node)}: waitUntil must be a direct ctx.waitUntil call`);
        return;
      }
      const line = lineOf(call);
      if (isExempt(call)) {
        result.exempt.push(line);
      } else {
        const [arg] = call.arguments;
        if (!arg || call.arguments.length !== 1) {
          result.problems.push(`line ${line}: ctx.waitUntil does not take beat("<id>", () => job)`);
        } else {
          recordBeatChain(arg, line, tick, "ctx.waitUntil");
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, tick));
  };

  const body = scheduledMethod(sf).body as ts.Block;
  for (const statement of body.statements) visit(statement, FALLTHROUGH_TICK);
  return result;
}

/** Every problem of `source` against the registry: the scan's, then the ids' and the entries'. */
function problemsOf(source: string): string[] {
  const { sites, problems } = scan(source);
  const out = [...problems];
  const ticks = new Set<WorkerTick>([...Object.values(BRANCH_TICKS), FALLTHROUGH_TICK]);
  for (const site of sites) {
    const entry = HEARTBEAT_REGISTRY.find((e) => e.id === site.id);
    if (!entry || entry.source !== "worker" || entry.tick === undefined) {
      out.push(`line ${site.line}: beat("${site.id}") has no Worker job entry in the registry`);
    } else if (entry.tick !== site.tick) {
      out.push(
        `line ${site.line}: beat("${site.id}") runs on the ${site.tick} tick but is registered for ${entry.tick}`,
      );
    }
  }
  for (const tick of ticks) {
    for (const id of workerJobIds(tick)) {
      const uses = sites.filter((s) => s.id === id && s.tick === tick);
      if (uses.length === 0)
        out.push(`the ${tick} tick's entry "${id}" has no beat in scheduled()`);
      for (const extra of uses.slice(1))
        out.push(`line ${extra.line}: beat("${id}") is used more than once`);
    }
  }
  for (const entry of HEARTBEAT_REGISTRY) {
    if (entry.source === "worker" && entry.tick !== undefined && !ticks.has(entry.tick))
      out.push(
        `the entry "${entry.id}" names the ${entry.tick} tick, which no region of scheduled() runs`,
      );
  }
  return out;
}

/** The value of `export const NAME = "..."` in the module `index.ts` imports `name` from. */
function importedCron(source: string, name: string): string {
  const sf = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    if (!bindings.elements.some((e) => e.name.text === name && !e.propertyName)) continue;
    const path = join(dirname(INDEX), `${statement.moduleSpecifier.text.replace(/\.js$/, "")}.ts`);
    const module = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
    for (const s of module.statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) {
          if (ts.isStringLiteral(d.initializer)) return d.initializer.text;
        }
      }
    }
    throw new Error(`${name} is not a string constant in ${path}`);
  }
  throw new Error(`index.ts does not import ${name}`);
}

const SOURCE = readFileSync(INDEX, "utf8");
const lineAt = (text: string, needle: string): number => {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`not in the text: ${needle}`);
  return text.slice(0, at).split("\n").length;
};
/** `SOURCE` with `from` replaced once by `to`; throws when `from` is not there exactly once. */
const mutated = (from: string, to: string): string => {
  const parts = SOURCE.split(from);
  if (parts.length !== 2) throw new Error(`expected one occurrence of ${from}`);
  return parts.join(to);
};

describe("every job of scheduled() passes through beat", () => {
  test("every ctx.waitUntil takes beat with an id of its region's tick, and every Worker job entry is used once", () => {
    expect(problemsOf(SOURCE)).toEqual([]);
    const { sites, exempt, branches } = scan(SOURCE);
    // As read, so a parser that found nothing cannot pass: one site per Worker job entry.
    expect(sites).toHaveLength(
      HEARTBEAT_REGISTRY.filter((e) => e.source === "worker" && e.tick !== undefined).length,
    );
    expect(branches.map((b) => b.constant).sort()).toEqual(Object.keys(BRANCH_TICKS).sort());
    // Exactly the neurobagel reconcile's callback.
    expect(exempt).toEqual([lineAt(SOURCE, "(work) => ctx.waitUntil(work)")]);
  });

  test("the runner feed's trigger has only the runner feed job", () => {
    const { sites } = scan(SOURCE);
    expect(sites.filter((site) => site.tick === "runner-feed").map((site) => site.id)).toEqual([
      "compute-runner-feed",
    ]);
  });

  test("the availability report's trigger has only the availability report sweep", () => {
    const { sites } = scan(SOURCE);
    expect(
      sites.filter((site) => site.tick === "availability-report").map((site) => site.id),
    ).toEqual(["availability-report-sweep"]);
  });

  test("each branch's constant is a cron of its tick's trigger entry", () => {
    for (const [constant, tick] of Object.entries(BRANCH_TICKS)) {
      const cron = importedCron(SOURCE, constant);
      expect({ constant, trigger: triggerEntryFor(cron)?.id ?? null }).toEqual({
        constant,
        trigger: `tick-${tick}`,
      });
    }
    expect(HEARTBEAT_REGISTRY.some((e) => e.id === `tick-${FALLTHROUGH_TICK}`)).toBe(true);
  });
});

describe("the guard refuses (in-memory copies of index.ts)", () => {
  test("a 30-minute site without beat: named by its line, and its entry has no beat", () => {
    const text = mutated(
      'beat("compute-reaper", () => reapExpiredHolds(env))',
      "reapExpiredHolds(env)",
    );
    const line = lineAt(text, "reapExpiredHolds(env)\n") - 1;
    expect(problemsOf(text)).toEqual([
      `line ${line}: ctx.waitUntil does not take beat("<id>", () => job)`,
      `the 30m tick's entry "compute-reaper" has no beat in scheduled()`,
    ]);
  });

  test("a stray ctx.waitUntil(somethingNew(env))", () => {
    const anchor = '    ctx.waitUntil(beat("scheduled-cleanup"';
    const text = mutated(anchor, `    ctx.waitUntil(somethingNew(env));\n${anchor}`);
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, "ctx.waitUntil(somethingNew(env))")}: ctx.waitUntil does not take beat("<id>", () => job)`,
    ]);
  });

  test.each([
    "const enqueue = ctx.waitUntil.bind(ctx);",
    "const { waitUntil: enqueue } = ctx;",
    'const { ["waitUntil"]: enqueue } = ctx;',
    'const enqueue = ctx["waitUntil"].bind(ctx);',
  ])("a stray alias in scheduled(): %s", (alias) => {
    const anchor = "    if (event.cron === MESH_SYNC_CRON) {";
    const text = mutated(anchor, `    ${alias}\n    enqueue(somethingNew(env));\n${anchor}`);
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, alias)}: waitUntil must be a direct ctx.waitUntil call`,
    ]);
  });

  test("a branch on a cron constant BRANCH_TICKS does not map", () => {
    const anchor = "    if (event.cron === AUTO_IMPORT_CRON) {";
    const text = mutated(
      anchor,
      `    if (event.cron === NEW_CRON) {\n      return;\n    }\n${anchor}`,
    );
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, "NEW_CRON")}: the branch on event.cron === NEW_CRON has no tick in BRANCH_TICKS`,
    ]);
  });

  test("event.cron read in any other shape: the branch is not recognized and its job counts as daily", () => {
    const text = mutated(
      "    if (event.cron === MESH_SYNC_CRON) {",
      "    if (event.cron === MESH_SYNC_CRON && event.cron !== AUTO_IMPORT_CRON) {",
    );
    const line = lineAt(text, "MESH_SYNC_CRON && ");
    const read = `line ${line}: event.cron is read outside an \`if (event.cron === CONSTANT)\` branch`;
    expect(problemsOf(text)).toEqual([
      read,
      read,
      `line ${line + 2}: beat("mesh-sync") runs on the daily tick but is registered for mesh`,
      `the mesh tick's entry "mesh-sync" has no beat in scheduled()`,
    ]);
  });

  test("a branch that does not end in return, so the daily jobs would also run on its tick", () => {
    const text = mutated(
      "      }\n      return;\n    }\n    // The runner feed uses",
      "      }\n    }\n    // The runner feed uses",
    );
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, "if (event.cron === HELD_IMPORT_SWEEP_CRON)")}: the branch on event.cron === HELD_IMPORT_SWEEP_CRON must end in return and have no else`,
    ]);
  });

  test("a daily site given a 30-minute id", () => {
    const text = mutated('beat("scheduled-cleanup"', 'beat("auto-import"');
    const line = lineAt(text, 'ctx.waitUntil(beat("auto-import"');
    expect(problemsOf(text)).toEqual([
      `line ${line}: beat("auto-import") runs on the daily tick but is registered for 30m`,
      `the daily tick's entry "scheduled-cleanup" has no beat in scheduled()`,
    ]);
  });

  test("a .catch moved inside the work, which would record every failure as ok", () => {
    const text = mutated(
      'beat("archive-retry-sweep", () => archiveRetrySweep(env))',
      'beat("archive-retry-sweep", () => archiveRetrySweep(env).catch(() => {}))',
    );
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, '"archive-retry-sweep"')}: beat("archive-retry-sweep")'s work is not the raw job call (\`() => job(...)\`, nothing chained inside)`,
    ]);
  });

  test("a ctx.waitUntil of a bare parameter outside a beat's work is not exempt", () => {
    const anchor = '    ctx.waitUntil(beat("scheduled-cleanup"';
    const text = mutated(anchor, `    [p].forEach((work) => ctx.waitUntil(work));\n${anchor}`);
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, "[p].forEach")}: ctx.waitUntil does not take beat("<id>", () => job)`,
    ]);
  });

  test("a callback in another beat's work is not exempt", () => {
    const text = mutated(
      "archiveRetrySweep(env))",
      "archiveRetrySweep(env, (work) => ctx.waitUntil(work)))",
    );
    expect(problemsOf(text)).toEqual([
      `line ${lineAt(text, "archiveRetrySweep(env, (work)")}: ctx.waitUntil does not take beat("<id>", () => job)`,
    ]);
  });

  test("a chained step without beat or with .catch inside its work is refused", () => {
    const target = `              beat("publication-pending-sweep", () =>
                sweepBlockedBidsValidationRequests(env, undefined, undefined, undefined, {
                  ciPendingOnly: true,
                }),
              )`;
    const dropped = mutated(
      target,
      "              sweepBlockedBidsValidationRequests(env, undefined, undefined, undefined, { ciPendingOnly: true })",
    );
    expect(problemsOf(dropped)).toEqual([
      `the import-release tick's entry "publication-pending-sweep" has no beat in scheduled()`,
    ]);
    const caughtInside = mutated(
      target,
      `              beat("publication-pending-sweep", () =>
                sweepBlockedBidsValidationRequests(env, undefined, undefined, undefined, {
                  ciPendingOnly: true,
                }).catch(() => {}),
              )`,
    );
    expect(problemsOf(caughtInside)).toEqual([
      `line ${lineAt(caughtInside, '"publication-pending-sweep"')}: beat("publication-pending-sweep")'s work is not the raw job call (\`() => job(...)\`, nothing chained inside)`,
    ]);
  });
});
