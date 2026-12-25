// CI TIER: unit-pure

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const REPO = join(import.meta.dir, "..");
const MIGRATIONS = join(REPO, "backend/src/db/migrations");
const CREATE_TABLE =
  /CREATE\s+(?:(?:TEMP|TEMPORARY|VIRTUAL)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?["`'\[]?([A-Za-z_]\w*)["`'\]]?\s*(?:\(|AS\b|USING\b)/gi;
const INTERPOLATED_TABLE =
  /CREATE\s+(?:(?:TEMP|TEMPORARY|VIRTUAL)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?(?:\\?["`'\[])?\$\{/gi;

const migratedTables = new Set(
  readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql"))
    .flatMap((file) =>
      [...readFileSync(join(MIGRATIONS, file), "utf8").matchAll(CREATE_TABLE)].map((match) =>
        match[1].toLowerCase(),
      ),
    ),
);

function scan(root: string, trees: string[]): { filesRead: number; findings: string[] } {
  let filesRead = 0;
  const findings: string[] = [];
  const files = trees.flatMap((tree) =>
    readdirSync(join(root, tree), { recursive: true, withFileTypes: true }),
  );
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".ts")) continue;
    const path = join(file.parentPath, file.name);
    if (path === import.meta.path) continue;

    const source = readFileSync(path, "utf8");
    filesRead++;
    for (const match of source.matchAll(CREATE_TABLE)) {
      const table = match[1].toLowerCase();
      if (!migratedTables.has(table)) continue;

      const line = source.slice(0, match.index).split("\n").length;
      findings.push(`${relative(root, path)}:${line}: ${table}`);
    }
    for (const match of source.matchAll(INTERPOLATED_TABLE)) {
      const line = source.slice(0, match.index).split("\n").length;
      findings.push(`${relative(root, path)}:${line}: interpolated table name`);
    }
  }
  return { filesRead, findings: findings.sort() };
}

test("the scan finds at least 100 table names in migrations", () => {
  expect(migratedTables.size).toBeGreaterThanOrEqual(100);
});

test("tests get migrated tables from the migrations", () => {
  const { filesRead, findings } = scan(REPO, ["test", "backend/test"]);
  expect(filesRead).toBeGreaterThanOrEqual(1_000);
  if (findings.length > 0) {
    throw new Error(
      `Use freshDb() or freshDbWithForeignKeys() for migrated tables and literal names for scratch tables:\n${findings.join("\n")}`,
    );
  }
});

test("the scan finds migrated DDL in nested files and allows scratch tables and name checks", () => {
  const root = mkdtempSync(join(tmpdir(), "nemar-test-schema-"));
  try {
    mkdirSync(join(root, "helpers"));
    writeFileSync(
      join(root, "helpers", "fixture.ts"),
      [
        'const t = "datasets";',
        '"CREATE TABLE datasets (id INTEGER)";',
        "`CREATE TABLE ${t} (id INTEGER)`;",
        '"CREATE TEMP TABLE datasets (id INTEGER)";',
        '"CREATE TABLE main.datasets (id INTEGER)";',
        '"CREATE TABLE [users] (id INTEGER)";',
        `"CREATE TABLE IF NOT EXISTS 'notices' (id INTEGER)";`,
        '"CREATE TABLE audit_log AS SELECT 1";',
        '"CREATE VIRTUAL TABLE datasets_fts USING fts5(title)";',
        '"CREATE VIRTUAL TABLE mesh_label_fts USING fts5(label_norm)";',
      ].join("\n"),
    );
    writeFileSync(
      join(root, "allowed.ts"),
      '"CREATE TABLE scratch_t (x)";\n"CREATE TABLE IF NOT EXISTS manifest_jobs";\n',
    );
    expect(scan(root, ["."])).toEqual({
      filesRead: 2,
      findings: [
        "helpers/fixture.ts:10: mesh_label_fts",
        "helpers/fixture.ts:2: datasets",
        "helpers/fixture.ts:3: interpolated table name",
        "helpers/fixture.ts:4: datasets",
        "helpers/fixture.ts:5: datasets",
        "helpers/fixture.ts:6: users",
        "helpers/fixture.ts:7: notices",
        "helpers/fixture.ts:8: audit_log",
        "helpers/fixture.ts:9: datasets_fts",
      ],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
