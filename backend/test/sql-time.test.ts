/** CI TIER: unit-pure. Reads source and resolves its SQL exports in-process. */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import ts from "typescript";
import { toSqlDatetime } from "../src/lib/sql-time";

const SRC = join(import.meta.dir, "../src");
// The scan checks ISO calls in the writer file. It cannot trace values built in another module.
const ISO_CALL = /\btoISOString\s*\(/g;
const SQL_EXPIRY_WRITE =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE)\s+[\w.]+(?:\s*\([^)]*\bexpires_at\b[^)]*\)|\s+SET\b[^`";]*\bexpires_at\b)/i;

const ALLOWED: Record<string, number> = {
  // The ISO call validates the PAT header. ledgerTime formats the stored expiry.
  "services/credential-probe.ts": 1,
};

async function importsExpirySql(source: ts.SourceFile, path: string): Promise<boolean> {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const names = bindings.elements
      .map((element) => (element.propertyName ?? element.name).text)
      .filter((name) => name.endsWith("_SQL"));
    if (!names.length) continue;
    const specifier = statement.moduleSpecifier.text;
    const sqlExports = await import(
      specifier.startsWith(".") ? join(dirname(path), specifier) : specifier
    );
    if (
      names.some(
        (name) => typeof sqlExports[name] === "string" && /\bexpires_at\b/i.test(sqlExports[name]),
      )
    ) {
      return true;
    }
  }
  return false;
}

const uncommentedPrinter = ts.createPrinter({ removeComments: true });

async function countIsoCallsInExpiryWriter(text: string, path: string): Promise<number> {
  if (text.search(ISO_CALL) === -1) return 0;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
  const code = uncommentedPrinter.printFile(source);
  const isoCalls = Array.from(code.matchAll(ISO_CALL)).length;
  if (isoCalls === 0 || !(SQL_EXPIRY_WRITE.test(code) || (await importsExpirySql(source, path)))) {
    return 0;
  }
  return isoCalls;
}

test("toSqlDatetime writes UTC through whole seconds", () => {
  expect(toSqlDatetime(Date.UTC(2026, 8, 10, 11, 7, 21, 484))).toBe("2026-09-10 11:07:21");
  expect(() => toSqlDatetime(Number.NaN)).toThrow(RangeError);
});

const fixturePath = join(SRC, "services/sql-time-fixture.ts");

test("the expiry scan flags ISO binds in inline SQL", async () => {
  const source = `db.prepare("INSERT INTO auth_codes (expires_at) VALUES (?)")
    .bind(new Date().toISOString());`;
  expect(await countIsoCallsInExpiryWriter(source, fixturePath)).toBe(1);
});

test("the expiry scan ignores ISO calls in comments", async () => {
  const source = `
    // Do not bind toISOString() for this column.
    /* The old writer used toISOString(). */
    db.prepare("INSERT INTO auth_codes (expires_at) VALUES (?)").bind("2026-09-10 11:07:21");
  `;
  expect(await countIsoCallsInExpiryWriter(source, fixturePath)).toBe(0);
});

test("the expiry scan flags ISO binds with imported expiry SQL", async () => {
  const source = `
    import { USER_BOUND_CODE_INSERT_SQL } from "./auth-code";
    db.prepare(USER_BOUND_CODE_INSERT_SQL).bind(email, hash, new Date().toISOString());
  `;
  expect(await countIsoCallsInExpiryWriter(source, fixturePath)).toBe(1);
});

test("expiry writers do not bind ISO text", async () => {
  const flagged: Record<string, number> = {};
  for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: SRC })) {
    const path = join(SRC, file);
    const isoCalls = await countIsoCallsInExpiryWriter(await readFile(path, "utf8"), path);
    if (isoCalls > 0) flagged[file] = isoCalls;
  }
  expect(flagged).toEqual(ALLOWED);
});
