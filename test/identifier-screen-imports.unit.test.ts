/** CI TIER: unit-pure. Parses the scanner's sources without executing them. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");

test("the identifier scanner imports only local modules and Bun and Node built-ins", () => {
  const visited = new Set<string>();
  const violations: string[] = [];

  function walk(path: string): void {
    if (visited.has(path)) return;
    visited.add(path);

    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);

    function check(specifier: ts.Expression | undefined): void {
      const from = relative(ROOT, path);
      if (!specifier || !ts.isStringLiteralLike(specifier)) {
        violations.push(`${from}: import or require must use a literal specifier`);
        return;
      }

      const name = specifier.text;
      if (name === "bun" || name.startsWith("node:")) return;
      if (!name.startsWith("./") && !name.startsWith("../")) {
        violations.push(`${from}: imports "${name}"`);
        return;
      }

      const target = Bun.resolveSync(name, dirname(path));
      const local = relative(ROOT, target);
      if (local.startsWith("../") || local.split("/").includes("node_modules")) {
        violations.push(`${from}: "${name}" resolves outside the local sources`);
        return;
      }
      walk(target);
    }

    function visit(node: ts.Node): void {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) check(node.moduleSpecifier);
      } else if (ts.isExternalModuleReference(node)) {
        check(node.expression);
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === "require")
        ) {
          check(node.arguments[0]);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(source);
  }

  walk(join(ROOT, "scripts/identifier-screen-ci.ts"));
  expect(violations).toEqual([]);
});
