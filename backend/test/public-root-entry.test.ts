/**
 * Which datasets need their own bucket-policy entry at `<id>/` (ADR 0194, #3323): the SQL of
 * `public-root-entry.ts` on a real, migrated SQLite database, and a scan that finds a query which answers the
 * question by itself. Such a query is how the move of a private dataset could make its files public: after the
 * copy its row says `prepublish`, while private files are still at `<id>/`.
 *
 * CI TIER: unit-pure. Offline.
 */

import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { STORAGE_LOCATIONS } from "../../shared/storage-location";
import { toolOrFail } from "../../test/scrub/helpers/require-tools";
import { startS3Standin } from "../../test/scrub/helpers/s3-standin";
import {
  buildPublicAccessPolicy,
  buildPublicAccessStatement,
  isDatasetPrivate,
  listPrivateDatasets,
  planEntryDrop,
  policyByteSize,
  privateEntryOf,
} from "../src/services/bucket-policy";
import {
  ENTRY_MUST_STAY_SQL,
  NEEDS_OWN_ENTRY_SQL,
  entriesThatMustStay,
} from "../src/services/public-root-entry";
import { freshDb, realD1 } from "./helpers/d1";

setDefaultTimeout(60_000);

const REPO = join(import.meta.dir, "..", "..");

/** The states of a move's record, and none. */
const RECORDS: Record<string, string | null> = {
  none: null,
  open: "NULL, NULL, NULL",
  emptied: "'2026-01-02', NULL, NULL",
  dropped: "'2026-01-02', '2026-01-03', NULL",
  "rolled back": "NULL, NULL, '2026-01-04'",
};

test("a private dataset needs its entry at the public root, on its way, and until its move is over", async () => {
  const db = freshDb();
  db.run(
    "INSERT INTO users (username, email, password_hash) VALUES ('entry', 'entry@example.org', 'x')",
  );
  const names = new Map<string, string>();
  for (const visibility of ["private", "public"]) {
    for (const location of STORAGE_LOCATIONS) {
      for (const [record, values] of Object.entries(RECORDS)) {
        const id = `nm${String(98000 + names.size).padStart(6, "0")}`;
        names.set(id, `${visibility} ${location} ${record}`);
        db.query(
          "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility, storage_location) SELECT ?, 'x', MAX(id), ?, ? FROM users",
        ).run(id, visibility, location);
        if (values !== null) {
          db.run(
            `INSERT INTO dataset_migrations (dataset_id, run_id, started_at, emptied_at, entry_dropped_at, rolled_back_at)
             VALUES ('${id}', 'x', '2026-01-01', ${values})`,
          );
        }
      }
    }
  }
  const asked = (sql: string) =>
    (
      db
        .query(`SELECT d.dataset_id AS id FROM datasets d WHERE ${sql} ORDER BY id`)
        .all() as Array<{
        id: string;
      }>
    ).map(({ id }) => names.get(id) as string);

  const every = Object.keys(RECORDS);
  const of = (visibility: string, location: string, records = every) =>
    records.map((record) => `${visibility} ${location} ${record}`);
  expect(asked(NEEDS_OWN_ENTRY_SQL).sort()).toEqual(
    [
      ...of("private", "public"),
      ...of("private", "migrating"),
      ...of("private", "returning"),
      ...of("private", "prepublish", ["open", "emptied"]),
      ...of("private", "promoting", ["open", "emptied"]),
    ].sort(),
  );
  const stay = [
    ...["private", "public"].flatMap((v) => [
      ...of(v, "migrating"),
      ...of(v, "returning"),
      ...of(v, "public", ["open"]),
      ...of(v, "prepublish", ["open"]),
      ...of(v, "promoting", ["open"]),
    ]),
  ].sort();
  expect(asked(ENTRY_MUST_STAY_SQL).sort()).toEqual(stay);
  const ids = [...names.keys()];
  const said = await entriesThatMustStay(realD1(db), ids);
  expect(said.map((id) => names.get(id) as string).sort()).toEqual(stay);
  expect(await entriesThatMustStay(realD1(db), [ids[0] as string])).toEqual([]);
  db.close(false);
});

/**
 * Every SQL text that compares `storage_location` with a word, and what a dataset at `migrating` or `returning` is
 * to it. A new one fails this test until somebody has said the same of it. The answers to "does it need its
 * entry" are in `public-root-entry.ts`, which is not listed.
 */
const COMPARED: Record<string, Array<[comparison: string, moving: string]>> = {
  "backend/src/services/archive-retry.ts": [
    ["IN ('public', 'prepublish')", "left out: its archive job would refuse to write"],
  ],
  "backend/src/services/copy-lanes-record.ts": [
    ["= 'prepublish'", "no look before a promotion: its lanes end, and their run is forgotten"],
    ["= 'promoting'", "no copying of a promotion goes on"],
    ["= 'public'", "no lock step after a promotion goes on"],
    ["= 'migrating'", "the lanes of its own move go on; at returning they end"],
  ],
  "backend/src/services/dataset-migration.ts": [
    ["= 'migrating'", "the copy is done: to prepublish, by the call that holds it"],
    ["= 'prepublish'", "of the decade: neither waits for its entry alone"],
    ["= 'prepublish'", "a rollback begins from prepublish only"],
    ["= 'prepublish'", "to returning, from prepublish only"],
  ],
  "backend/src/services/migration-entry.ts": [
    ["= 'prepublish'", "not opened again: its files are at the public root by right"],
    ["= 'prepublish'", "not looked at: its public root is in use"],
    ["= 'prepublish'", "its git-annex branch is the move's own to look at"],
  ],
  "backend/src/services/migration-record.ts": [
    ["<> 'promoting'", "may be worked on; a publication may not be interfered with"],
    ["= 'prepublish'", "listed below"],
    ["= 'public'", "a move begins at the public root"],
    ["IN ('public', 'migrating', 'returning')", "listed: it does not conform yet"],
  ],
  "backend/src/services/promotion.ts": [
    ["= 'prepublish'", "no promotion begins"],
    ["= 'promoting'", "no promotion ends"],
    ["= 'promoting'", "it has no promotion to report"],
    ["= 'public'", "no look for late files: it was never published"],
  ],
  "backend/src/services/s3.ts": [
    ["<> 'prepublish'", "a candidate for a derivative entry, which its own entry makes needless"],
    ["= 'prepublish'", "its entry is not released"],
    ["= 'public'", "its entry is not released"],
  ],
  "backend/src/services/staged-cleanup.ts": [
    ["= 'public'", "no staged copy to delete: it was never published"],
  ],
};

/** The string and template literals of a file, each as it is written. */
function literals(path: string): string[] {
  const source = ts.createSourceFile(
    path,
    readFileSync(join(REPO, path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      found.push(node.getText(source));
    } else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
const sources = () =>
  ["backend/src", "src", "shared", "scripts"].flatMap((tree) =>
    [...new Bun.Glob("**/*.ts").scanSync(join(REPO, tree))]
      .filter((path) => !path.includes("node_modules/") && !path.endsWith(".d.ts"))
      .map((path) => `${tree}/${path}`)
      .filter((path) => path !== "backend/src/services/public-root-entry.ts"),
  );
const COMPARISON = /storage_location\s*((?:=|<>|!=|NOT IN|IN)\s*(?:'\w+'|\([^)]*\)))/g;
/** A SET is no comparison: it is what comes before the WHERE of an UPDATE. */
const withoutSet = (sql: string) => sql.replace(/\bSET\b[\s\S]*?\bWHERE\b/g, "WHERE");

test("every SQL that compares a location is known, and what a moving dataset is to it", () => {
  const found: Record<string, string[]> = {};
  for (const path of sources()) {
    const compared = literals(path).flatMap((sql) =>
      [...withoutSet(sql).matchAll(COMPARISON)].map((match) => match[1] as string),
    );
    if (compared.length > 0) found[path] = compared.sort();
  }
  const known = Object.fromEntries(
    Object.entries(COMPARED).map(([path, list]) => [path, list.map(([what]) => what).sort()]),
  );
  expect(found).toEqual(known);
});

test("a query for private datasets by their location is built from the one that knows of moves", () => {
  // The beginning, the lanes and the end of a move, and the list of what has not moved, ask something else.
  const others = [
    "backend/src/services/copy-lanes-record.ts",
    "backend/src/services/dataset-migration.ts",
    "backend/src/services/migration-record.ts",
  ];
  const found = sources().filter((path) =>
    literals(path).some(
      (sql) =>
        /visibility\s*(?:=\s*'private'|(?:<>|!=)\s*'public')/.test(sql) &&
        /storage_location\s*(?:=|<>|!=|IN)/.test(withoutSet(sql)),
    ),
  );
  expect(found.sort()).toEqual(others);
  const user = literals("backend/src/services/s3.ts").filter((sql) =>
    sql.includes("${NEEDS_OWN_ENTRY_SQL}"),
  );
  expect(user).toHaveLength(2);
});

test("the public statement lets a stranger read current objects, and no version", () => {
  // The old files leave noncurrent versions at `<id>/` when the entry goes. `s3:GetObjectVersion` is another
  // permission, which nobody without credentials may be given.
  expect(buildPublicAccessStatement("nemar", ["nm000111"])).toMatchObject({
    Effect: "Allow",
    Principal: "*",
    Action: "s3:GetObject",
  });
});

test("an entry of its own costs its length, one inside a wildcard costs more to take out", () => {
  const decade = Array.from({ length: 10 }, (_, i) => `nm00054${i}`);
  const policy = buildPublicAccessPolicy("nemar", ["nm000111", "nm000222", ...decade]);
  expect(privateEntryOf(policy, "nemar", "nm000111")).toBe("nm000111");
  expect(privateEntryOf(policy, "nemar", "nm000545")).toBe("nm00054?");
  expect(privateEntryOf(policy, "nemar", "nm000112")).toBeNull();

  const own = planEntryDrop(policy, "nemar", ["nm000111", "nm000112"], []);
  expect(own.dropped).toEqual(["nm000111"]);
  expect(own.bytesWithThem - own.bytes).toBe('"arn:aws:s3:::nemar/nm000111/*",'.length);
  expect(own.bytes).toBe(policyByteSize(own.next));
  expect(listPrivateDatasets(own.next, "nemar")).toEqual(["nm000222", ...decade]);

  const inside = planEntryDrop(policy, "nemar", ["nm000545"], []);
  expect(inside.bytes).toBeGreaterThan(inside.bytesWithThem);
  const whole = planEntryDrop(policy, "nemar", decade, []);
  expect(whole.bytes).toBeLessThan(whole.bytesWithThem);
  expect(listPrivateDatasets(whole.next, "nemar")).toEqual(["nm000111", "nm000222"]);
});

test.skipIf(!toolOrFail("aws", Bun.which("aws") !== null))(
  "the script that rewrites the whole policy keeps an entry with nothing listed under it",
  async () => {
    const s3 = startS3Standin({ region: "us-east-2" });
    try {
      s3.putObject("nemar", "nm000111/version/x", new Uint8Array(1));
      s3.putObject("nemar", "nm000333/version/x", new Uint8Array(1));
      s3.setBucketPolicy(buildPublicAccessPolicy("nemar", ["nm000111", "nm000222"]));
      const run = Bun.spawn(
        [process.execPath, "--no-env-file", join(REPO, "scripts/migrate-s3-public-policy.ts")],
        {
          env: {
            PATH: process.env.PATH,
            HOME: "/nonexistent",
            AWS_ENDPOINT_URL_S3: s3.url,
            AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
            AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
            AWS_REGION: "us-east-2",
            AWS_EC2_METADATA_DISABLED: "true",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const out = await new Response(run.stdout).text();
      expect(await run.exited, out + (await new Response(run.stderr).text())).toBe(0);
      const policy = JSON.parse(out.slice(out.indexOf("New policy preview:") + 19));
      expect(isDatasetPrivate(policy, "nemar", "nm000222")).toBe(true);
      expect(listPrivateDatasets(policy, "nemar")).toEqual(["nm000111", "nm000222"]);
      expect(s3.opCount("PutBucketPolicy")).toBe(0);
    } finally {
      s3.stop();
    }
  },
);
