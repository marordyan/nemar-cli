/**
 * The bucket's lifecycle rules as this repository writes them down for the owner to install (ADR 0194,
 * decision 5): old versions under `prepublish/` expire, and no rule expires a current object, which an
 * `Expiration` with days or a date would.
 *
 * CI TIER: unit-pure. Offline: it reads two JSON files.
 */

import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

interface Rule {
  ID: string;
  Status: string;
  Filter: { Prefix?: string };
  Expiration?: Record<string, unknown>;
  NoncurrentVersionExpiration?: { NoncurrentDays: number };
}

const SCRIPTS = join(import.meta.dir, "..", "scripts");
const FILES = readdirSync(SCRIPTS).filter((name) => /^s3-lifecycle-.*\.json$/.test(name));
const rulesOf = (file: string) =>
  (JSON.parse(readFileSync(join(SCRIPTS, file), "utf8")) as { Rules: Rule[] }).Rules;

test("the prepublish rule is about that prefix, and expires old versions and lone markers only", () => {
  expect(rulesOf("s3-lifecycle-prepublish.json")).toEqual([
    {
      ID: "expire-noncurrent-prepublish-versions",
      Filter: { Prefix: "prepublish/" },
      Status: "Enabled",
      NoncurrentVersionExpiration: { NoncurrentDays: 30 },
      Expiration: { ExpiredObjectDeleteMarker: true },
    },
  ]);
});

test("no rule expires a current object", () => {
  expect(FILES).toContain("s3-lifecycle-archives.json");
  for (const rule of FILES.flatMap(rulesOf)) {
    expect(Object.keys(rule.Expiration ?? {}), rule.ID).not.toContain("Days");
    expect(Object.keys(rule.Expiration ?? {}), rule.ID).not.toContain("Date");
  }
});
