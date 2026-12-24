/**
 * Every write that can take a dataset away from public purges its cached public gate answer (ADR 0173,
 * #2975).
 *
 * The data plane keeps a dataset's public gate answer in the Workers Cache API for 7 days, and only the
 * purge by URL ends it sooner. So the guarantee is exactly as strong as the set of code paths that lower
 * `datasets.visibility` or delete a row, and a new one added without a purge would leave a dataset
 * downloadable for up to a week after it went private. This file scans `backend/src` and the migrations
 * added after this test was written for every such write and pins the list: a new write fails the test
 * until it is classified here, either with the purge or with the reason it cannot leave a public answer
 * behind.
 *
 * What counts as a write (widened in the review of #3035, each shape proven by the self-test below):
 * `UPDATE`, `UPDATE OR <conflict>`, `DELETE FROM`, `REPLACE INTO`, `INSERT OR REPLACE INTO` and an
 * `INSERT INTO ... ON CONFLICT ... DO UPDATE SET` on `datasets`, `"datasets"`, `` `datasets` `` or
 * `main.datasets`, with or without an alias and with or without a `WHERE`; an `UPDATE` whose `SET` list
 * is interpolated from fragments is `dynamic`; and a string literal that is a bare `visibility = ...`
 * fragment is pinned on its own.
 *
 * The runtime proofs live beside the routes: `unpublish.test.ts`, `public-gate-purge-paths.test.ts` and
 * `purge-gate-route.test.ts` drive the purges against a Cloudflare stand-in.
 *
 * CI TIER: unit-pure. Reads source files; no D1, no network.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";

const SRC = join(import.meta.dir, "..", "src");
const MIGRATIONS = join(SRC, "db", "migrations");
/** The highest migration when this pin was written; every later one is scanned like source. */
const MIGRATIONS_SCANNED_AFTER = 194;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

const rel = (file: string) =>
  file
    .slice(SRC.length + 1)
    .split(sep)
    .join("/");

/** The head of a statement that writes `datasets`, in every spelling SQLite accepts here. */
const WRITE_HEAD =
  /\b(UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|REPLACE\s+INTO|INSERT\s+OR\s+REPLACE\s+INTO|INSERT\s+INTO)\s+["`]?(?:main\.)?datasets\b["`]?/gi;
/** Where a statement's text ends, as far as the scan is concerned: its binding call, or 800 characters. */
const STATEMENT_END = /\.(?:bind|run|first|all|raw)\(/;
/** The value a statement assigns to `visibility`, when it assigns one. */
const VISIBILITY_VALUE = /\bvisibility\s*=\s*('public'|'private'|\?|[^\s,)]+)/i;
/** An interpolation that is not inside a quoted SQL string: a column list built elsewhere. */
const BARE_INTERPOLATION = /(?<!['"])\$\{/;
/** A string or template literal in code (a template's nested backticks are not followed). */
const LITERAL = /`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
/** `visibility =` as an assignment or comparison, never `===`. */
const VISIBILITY_EQUALS = /\bvisibility\s*=(?!=)/gi;
/** The SQL words that put what follows them in a condition rather than a SET list. */
const SQL_CONTEXT = /\b(SET|WHERE|AND|OR|WHEN|ON|HAVING|SELECT|CASE)\b/gi;

/**
 * How many literals in `code` hold a `visibility =` that could be an assignment: one not inside a
 * statement the write scan already classified, and not after a condition word (WHERE, AND, OR, WHEN,
 * ON, HAVING, SELECT, CASE), and not `= 'public'`, which can only raise it. A fragment like `"anonymous = 1, visibility = 'private'"` or
 * `` `visibility = ${v}` `` counts; `"... WHERE visibility = 'public'"` does not.
 */
function fragmentCount(code: string): number {
  let count = 0;
  for (const literal of code.matchAll(LITERAL)) {
    const body = literal[0];
    if (new RegExp(WRITE_HEAD.source, "i").test(body)) continue;
    for (const hit of body.matchAll(VISIBILITY_EQUALS)) {
      const before = body.slice(0, hit.index);
      const word = [...before.matchAll(SQL_CONTEXT)].at(-1)?.[1]?.toUpperCase();
      if (word !== undefined && word !== "SET") continue;
      // `visibility = 'public'` can only raise it (or test for it): never a path away from public.
      if (/^\s*'public'/.test(body.slice((hit.index ?? 0) + hit[0].length))) continue;
      count++;
      break;
    }
  }
  return count;
}

type Kind = "lowering" | "raising" | "dynamic";

/** Classify one statement's text, from its head to its end. */
function classify(statement: string): Kind | null {
  const head = /^\s*(\w+(?:\s+\w+){0,3})/.exec(statement)?.[1]?.toUpperCase() ?? "";
  if (head.startsWith("DELETE") || head.startsWith("REPLACE") || head.includes("OR REPLACE")) {
    return "lowering";
  }
  let assignments: string;
  if (head.startsWith("INSERT")) {
    const conflict = /ON\s+CONFLICT[\s\S]*?DO\s+UPDATE\s+SET\b([\s\S]*)/i.exec(statement);
    if (!conflict) return null;
    if (/excluded\.visibility/i.test(conflict[1])) return "lowering";
    assignments = conflict[1].split(/\bWHERE\b/i)[0];
  } else {
    const set = /\bSET\b([\s\S]*)/i.exec(statement);
    if (!set) return null;
    assignments = set[1].split(/\bWHERE\b/i)[0];
  }
  const value = VISIBILITY_VALUE.exec(assignments)?.[1];
  if (value !== undefined) return value === "'public'" ? "raising" : "lowering";
  return BARE_INTERPOLATION.test(assignments) ? "dynamic" : null;
}

interface Found {
  lowering: number;
  raising: number;
  dynamic: number;
  fragments: number;
}

function scanText(text: string): Found {
  const found: Found = { lowering: 0, raising: 0, dynamic: 0, fragments: 0 };
  for (const match of text.matchAll(WRITE_HEAD)) {
    const rest = text.slice(match.index, (match.index ?? 0) + 800);
    const end = STATEMENT_END.exec(rest)?.index ?? rest.length;
    const kind = classify(rest.slice(0, end));
    if (kind) found[kind]++;
  }
  // Fragments are counted in code only: prose in a comment quotes `visibility = 'public'` often.
  const code = text
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
  found.fragments = fragmentCount(code);
  return found;
}

function scan(): Record<string, Found> {
  const out: Record<string, Found> = {};
  for (const file of sourceFiles(SRC)) {
    const found = scanText(readFileSync(file, "utf8"));
    if (found.lowering + found.raising + found.dynamic + found.fragments > 0)
      out[rel(file)] = found;
  }
  return out;
}

const pick = (found: Record<string, Found>, key: keyof Found) =>
  Object.fromEntries(
    Object.entries(found)
      .filter(([, f]) => f[key] > 0)
      .map(([file, f]) => [file, f[key]]),
  );

/**
 * Every file that can lower visibility or delete a row, with how many such statements it holds and
 * how it keeps the gate honest: `purge` (it calls `purgePublicGate` after the write) or the reason no
 * public answer can be cached for the rows it writes.
 */
const LOWERING: Readonly<
  Record<string, { count: number; purge: true } | { count: number; exempt: string }>
> = {
  "services/visibility.ts": { count: 1, purge: true },
  "services/deletion.ts": { count: 1, purge: true },
  "routes/admin/datasets-lifecycle.ts": { count: 1, purge: true },
  "routes/datasets/upload.ts": {
    count: 2,
    exempt:
      "both delete a row the same request inserted with visibility 'private' (a failed create's rollback); no public answer exists for it",
  },
  "routes/admin/imports.ts": {
    count: 1,
    exempt:
      "deletes a folded OpenNeuro catalog shadow (owner nemar-system, dataset_id = the `ds` source id), which `isValidDatasetId` refuses before the gate reads D1 or the cache",
  },
};

/** Files that only ever set visibility to 'public'; a publication needs no purge. */
const RAISING_ONLY: Readonly<Record<string, number>> = {
  "routes/datasets/publication.ts": 1,
  // Two statements and the manual-repair instruction an administrator is given when one fails.
  "services/publication-orchestrator.ts": 3,
};

/** `UPDATE datasets SET ${...}`: a column list interpolated from elsewhere, read and judged by hand. */
const DYNAMIC: Readonly<Record<string, { count: number; reason: string }>> = {
  "routes/datasets/upload.ts": {
    count: 2,
    reason:
      "the resume and PUT updates interpolate `ATTESTATION_SET_SQL`, which only sets attestation",
  },
  "services/anonymity.ts": {
    count: 1,
    reason:
      "markAnonymous's concealment: the interpolation is the list of enrichment paths `json_remove` blinds; it sets anonymous, authors and enrichment_json, never visibility",
  },
  "services/dataset-migration.ts": {
    count: 2,
    reason:
      "a private dataset's move: both interpolate the archive columns `NO_ARCHIVE_SQL` clears, and set storage_location, never visibility",
  },
  "services/identifier-sweep.ts": {
    count: 3,
    reason:
      "the identifier sweep's stamps: interpolated json paths and failure-count expressions inside `sweep_stamps` only",
  },
  "services/promotion.ts": {
    count: 1,
    reason:
      "the end of a promotion interpolates `NO_ARCHIVE_SQL`, the archive columns it clears, and sets storage_location, never visibility",
  },
  "services/zarr-fidelity-sweep.ts": {
    count: 1,
    reason:
      "the fidelity sweep's verdict stamp: the interpolation is its logic version, a value inside `sweep_stamps`",
  },
  "services/zarr-stale-conversion-sweep.ts": {
    count: 2,
    reason:
      "both stale-conversion updates interpolate Zarr failure columns and values inside `sweep_stamps`, never visibility",
  },
  "routes/callbacks/zarr-ready.ts": {
    count: 2,
    reason:
      "the ready and failed callbacks interpolate only the value assigned to `sweep_stamps`, never visibility",
  },
};

/** Literals holding a `visibility =` outside a condition or a classified statement, each judged by hand. */
const FRAGMENTS: Readonly<Record<string, { count: number; reason: string }>> = {
  "routes/admin/fleet.ts": {
    count: 2,
    reason: "WHERE filters of the fleet listings' SELECTs (`?visibility=`), never a SET",
  },
  "services/public-root-entry.ts": {
    count: 1,
    reason: "a condition of SELECTs: which private datasets need their own policy entry",
  },
};

describe("the writes that take a dataset away from public (ADR 0173)", () => {
  const found = scan();

  test("the scan finds exactly the pinned lowering writes; a new one must be classified here", () => {
    expect(pick(found, "lowering")).toEqual(
      Object.fromEntries(Object.entries(LOWERING).map(([file, entry]) => [file, entry.count])),
    );
  });

  test("the scan finds exactly the pinned raising writes", () => {
    expect(pick(found, "raising")).toEqual(RAISING_ONLY);
  });

  test("an interpolated SET list or a bare visibility fragment is classified by hand", () => {
    expect(pick(found, "dynamic")).toEqual(
      Object.fromEntries(Object.entries(DYNAMIC).map(([file, entry]) => [file, entry.count])),
    );
    expect(pick(found, "fragments")).toEqual(
      Object.fromEntries(Object.entries(FRAGMENTS).map(([file, entry]) => [file, entry.count])),
    );
  });

  test("every lowering write that is not exempt purges the gate (MUTATION: drop a purgePublicGate call)", () => {
    const missing = Object.entries(LOWERING)
      .filter(([, entry]) => "purge" in entry)
      .filter(([file]) => !/\bpurgePublicGate\(/.test(readFileSync(join(SRC, file), "utf8")))
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });

  test("no migration after the pin lowers visibility or deletes a row without a purge decision", () => {
    const later = readdirSync(MIGRATIONS)
      .filter((name) => /^\d{4}_.*\.sql$/.test(name))
      .filter((name) => Number(name.slice(0, 4)) > MIGRATIONS_SCANNED_AFTER);
    const writes = later
      .map((name) => [name, scanText(readFileSync(join(MIGRATIONS, name), "utf8"))] as const)
      .filter(([, f]) => f.lowering + f.dynamic > 0)
      .map(([name]) => name);
    expect(writes).toEqual([]);
  });
});

describe("the scanner catches every shape it claims to (review of #3035)", () => {
  // Each sample is a statement as it would sit in source. A lowering or dynamic one must be caught; a
  // read, a raise, a WHERE-only mention and another table must not.
  const CAUGHT: ReadonlyArray<[string, string, Kind]> = [
    ["plain", "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?", "lowering"],
    ["alias", "UPDATE datasets AS d SET visibility = 'private' WHERE d.dataset_id = ?", "lowering"],
    ["bare alias", "UPDATE datasets d SET visibility = ? WHERE d.id = ?", "lowering"],
    ["quoted", `UPDATE "datasets" SET visibility = 'private' WHERE dataset_id = ?`, "lowering"],
    ["backticked", "UPDATE `datasets` SET visibility = 'private'", "lowering"],
    ["no WHERE", "UPDATE datasets SET visibility = 'private'", "lowering"],
    [
      "long SET list",
      `UPDATE datasets SET ${"x = 1, ".repeat(80)}visibility = 'private' WHERE dataset_id = ?`,
      "lowering",
    ],
    [
      "parameter with interpolation after it",
      "UPDATE datasets SET visibility = ?${extra} WHERE",
      "lowering",
    ],
    [
      "or ignore",
      "UPDATE OR IGNORE datasets SET visibility = 'private' WHERE dataset_id = ?",
      "lowering",
    ],
    ["schema", "UPDATE main.datasets SET visibility = 'private' WHERE dataset_id = ?", "lowering"],
    ["dynamic SET", "UPDATE datasets SET ${sets.join(', ')} WHERE dataset_id = ?", "dynamic"],
    [
      "replace",
      "INSERT OR REPLACE INTO datasets (dataset_id, visibility) VALUES (?, 'private')",
      "lowering",
    ],
    ["replace into", "REPLACE INTO datasets (dataset_id) VALUES (?)", "lowering"],
    [
      "upsert literal",
      "INSERT INTO datasets (dataset_id) VALUES (?) ON CONFLICT(dataset_id) DO UPDATE SET visibility = 'private'",
      "lowering",
    ],
    [
      "upsert excluded",
      "INSERT INTO datasets (dataset_id, visibility) VALUES (?, ?) ON CONFLICT(dataset_id) DO UPDATE SET visibility = excluded.visibility",
      "lowering",
    ],
    ["delete", "DELETE FROM datasets WHERE dataset_id = ?", "lowering"],
    ["delete quoted", `DELETE FROM "datasets" WHERE dataset_id = ?`, "lowering"],
    ["delete schema", "DELETE FROM main.datasets WHERE dataset_id = ?", "lowering"],
    ["raise", "UPDATE datasets SET visibility = 'public', x = 1 WHERE id = ?", "raising"],
  ];

  test.each(CAUGHT)("%s is classified", (_name, sql, kind) => {
    const found = scanText(`db.prepare(\`${sql}\`).bind(id).run();`);
    expect(found[kind]).toBe(1);
  });

  const IGNORED: ReadonlyArray<[string, string]> = [
    ["WHERE-only mention", "UPDATE datasets SET name = ? WHERE visibility = 'private'"],
    [
      "json path interpolation",
      "UPDATE datasets SET sweep_stamps = json_set(sweep_stamps, '${PATH}', 1) WHERE id = ?",
    ],
    ["another table", "DELETE FROM dataset_versions WHERE dataset_id = ?"],
    ["a plain insert", "INSERT INTO datasets (dataset_id, visibility) VALUES (?, 'private')"],
    ["a read", "SELECT visibility FROM datasets WHERE dataset_id = ?"],
  ];

  test.each(IGNORED)("%s is not a write", (_name, sql) => {
    const found = scanText(`db.prepare(\`${sql}\`).bind(id).run();`);
    expect(found.lowering + found.raising + found.dynamic).toBe(0);
  });

  test("a bare visibility fragment is counted in code, not in a comment", () => {
    expect(scanText("// the row is `visibility = 'private'` here").fragments).toBe(0);
    expect(scanText(`sets.push("visibility = ?");`).fragments).toBe(1);
    expect(scanText("const f = `visibility = 'private'`;").fragments).toBe(1);
    // Review of #3035, round 2: an interpolated value and a multi-column fragment.
    expect(scanText("sets.push(`visibility = ${v}`);").fragments).toBe(1);
    expect(scanText(`sets.push("anonymous = 1, visibility = 'private'");`).fragments).toBe(1);
    // A condition, a comparison in code and a statement the write scan owns are not fragments.
    expect(scanText(`where.push("d.status = 'active' AND visibility = ?");`).fragments).toBe(0);
    expect(scanText("const ok = `${row.visibility === 'public'}`;").fragments).toBe(0);
    expect(scanText(`if (!viewer) return "d.visibility = 'public'";`).fragments).toBe(0);
    expect(
      scanText("db.prepare(\"UPDATE datasets SET visibility = 'private' WHERE id = ?\").run();")
        .fragments,
    ).toBe(0);
  });
});
