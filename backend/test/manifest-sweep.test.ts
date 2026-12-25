/**
 * Tests for the daily manifest-integrity sweep (#1130): the exact candidate
 * query run against a real in-memory SQLite db (bun:sqlite, no mocks) with
 * every migration applied so the schema matches production.
 *
 * The predicates are load-bearing the same way the missing-manifest doctor
 * check's are: auto-regenerating a manifest for a private or deleted dataset
 * would leak content, and a null github_repo has nothing to regenerate from.
 * The sweep adds a recency window on dataset_versions.created_at, bounding
 * the per-run S3 subrequest cost inside the shared cron invocation.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  MANIFEST_SWEEP_QUERY,
  MANIFEST_SWEEP_WINDOW,
  manifestIntegritySweep,
} from "../src/services/manifest-sweep";
import type { Bindings } from "../src/types/bindings";
import { realD1 } from "./helpers/d1";
import { startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const MIGRATIONS_DIR = join(import.meta.dir, "../src/db/migrations");

function freshDb(): Database {
  const db = new Database(":memory:");
  for (const file of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, email, github_username, status)
     VALUES (1, 'alice', 'alice@nemar.org', 'alice', 'approved')`,
  ).run();
  return db;
}

function insertDataset(
  db: Database,
  d: {
    dataset_id: string;
    status?: string;
    visibility?: string;
    github_repo?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO datasets (dataset_id, owner_user_id, name, status, visibility, github_repo)
     VALUES (?, 1, ?, ?, ?, ?)`,
  ).run(
    d.dataset_id,
    d.dataset_id,
    d.status ?? "active",
    d.visibility ?? "public",
    d.github_repo === undefined
      ? `https://github.com/nemarDatasets/${d.dataset_id}`
      : d.github_repo,
  );
}

function insertVersion(db: Database, datasetId: string, version: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO dataset_versions (dataset_id, version, doi, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(datasetId, version, `10.82901/nemar.${datasetId}.v${version}`, createdAt);
}

function runSweepQuery(db: Database): Array<{ dataset_id: string; version: string }> {
  const rows = db.prepare(MANIFEST_SWEEP_QUERY).all(MANIFEST_SWEEP_WINDOW) as Array<{
    dataset_id: string;
    version: string;
  }>;
  return rows.map((r) => ({ dataset_id: r.dataset_id, version: r.version }));
}

describe("manifestIntegritySweep reads before attempting recovery", () => {
  test.each([403, 404])("HTTP %i on the manifest presence check", async (status) => {
    using db = freshDb();
    const datasetId = "nm000210";
    const path = `/${datasetId}/version/v1.0.0.json`;
    insertDataset(db, { dataset_id: datasetId, github_repo: `nemarDatasets/${datasetId}` });
    insertVersion(db, datasetId, "1.0.0", new Date().toISOString().slice(0, 19).replace("T", " "));

    const s3 = startS3ManifestStandin();
    if (status === 403) s3.setFixedStatus(path, 403, "HEAD");
    // On the 404 control, an upload lands between the presence HEAD and the recovery re-check.
    else s3.setFixedStatus(path, 200, "GET");

    const upstreams: string[] = [];
    const logs: string[] = [];
    const realFetch = globalThis.fetch;
    const realLog = console.log;
    const realError = console.error;
    globalThis.fetch = new Proxy(realFetch, {
      apply(target, thisArg, args) {
        const req = new Request(args[0], args[1]);
        const url = new URL(req.url);
        // The cron keeps its production-only fence and does not use an S3 endpoint override.
        if (url.origin === "https://cron-fixture.s3.us-east-1.amazonaws.com") {
          return Reflect.apply(target, thisArg, [new Request(`${s3.url}${url.pathname}`, req)]);
        }
        upstreams.push(url.origin);
        throw new Error("Unexpected upstream call from manifest recovery");
      },
    });
    console.log = console.error = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    try {
      await manifestIntegritySweep({
        DB: realD1(db),
        ENVIRONMENT: "production",
        S3_BUCKET: "cron-fixture",
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "test-access-key",
        AWS_SECRET_ACCESS_KEY: "test-secret-key",
        GITHUB_ADMIN_PAT: "test-pat",
      } as Bindings);

      if (status === 403) {
        expect(logs.at(-1)).toContain("candidates=1 missing=0 check_failures=1");
        expect(s3.log.map((r) => [r.method, r.path, r.signed, r.status])).toEqual([
          ["HEAD", path, false, 403],
          ["HEAD", path, true, 403],
        ]);
      } else {
        expect(logs.at(-1)).toContain(
          "candidates=1 missing=1 fixed=0 skipped=1 failed=0 check_failures=0",
        );
        expect(s3.log.map((r) => [r.method, r.path, r.signed, r.status])).toEqual([
          ["HEAD", path, false, 404],
          ["GET", path, false, 200],
        ]);
      }
      expect(upstreams).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      console.log = realLog;
      console.error = realError;
      s3.stop();
    }
  });
});

describe("manifestIntegritySweep checks presence without reading the manifest (#3300)", () => {
  test("a present manifest is answered by a HEAD: none of its bytes move", async () => {
    using db = freshDb();
    const datasetId = "nm000211";
    const path = `/${datasetId}/version/v1.0.0.json`;
    insertDataset(db, { dataset_id: datasetId, github_repo: `nemarDatasets/${datasetId}` });
    insertVersion(db, datasetId, "1.0.0", new Date().toISOString().slice(0, 19).replace("T", " "));
    const s3 = startS3ManifestStandin();
    // A large manifest: a GET would move all of it into the invocation.
    s3.put(path, JSON.stringify({ files: { pad: "x".repeat(4 * 1024 * 1024) } }));

    const logs: string[] = [];
    const realFetch = globalThis.fetch;
    const realLog = console.log;
    const realError = console.error;
    globalThis.fetch = new Proxy(realFetch, {
      apply(target, thisArg, args) {
        const req = new Request(args[0], args[1]);
        const url = new URL(req.url);
        if (url.origin === "https://cron-fixture.s3.us-east-1.amazonaws.com") {
          return Reflect.apply(target, thisArg, [new Request(`${s3.url}${url.pathname}`, req)]);
        }
        throw new Error(`Unexpected upstream call: ${url.origin}`);
      },
    });
    console.log = console.error = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    try {
      await manifestIntegritySweep({
        DB: realD1(db),
        ENVIRONMENT: "production",
        S3_BUCKET: "cron-fixture",
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "test-access-key",
        AWS_SECRET_ACCESS_KEY: "test-secret-key",
        GITHUB_ADMIN_PAT: "test-pat",
      } as Bindings);
      expect(logs.at(-1)).toContain("candidates=1 missing=0 check_failures=0");
      expect(s3.log.map((r) => [r.method, r.path, r.status, r.bytesSent])).toEqual([
        ["HEAD", path, 200, 0],
      ]);
    } finally {
      globalThis.fetch = realFetch;
      console.log = realLog;
      console.error = realError;
      s3.stop();
    }
  });
});

describe("manifest-sweep candidate query", () => {
  let db: Database;

  beforeEach(() => {
    db = freshDb();
  });

  test("selects a recent version of an active public dataset with a repo", () => {
    insertDataset(db, { dataset_id: "nm000225" });
    insertVersion(db, "nm000225", "1.1.0", "2026-06-03 02:49:23");
    // Pin the window semantics with a live timestamp too: datetime('now')
    // versions must always be inside a '-30 days' window.
    insertDataset(db, { dataset_id: "nm000300" });
    db.prepare("INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, ?, ?)").run(
      "nm000300",
      "1.0.0",
      "10.82901/nemar.nm000300.v1.0.0",
    );

    const rows = runSweepQuery(db);
    expect(rows.map((r) => r.dataset_id)).toContain("nm000300");
    // The June timestamp is outside the 30-day window relative to the real
    // clock, so it must NOT appear: the window is what keeps the sweep
    // bounded, and silently widening it would blow the subrequest budget.
    expect(rows.map((r) => r.dataset_id)).not.toContain("nm000225");
  });

  test("excludes versions older than the window", () => {
    insertDataset(db, { dataset_id: "nm000101" });
    db.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, created_at)
       VALUES (?, ?, ?, datetime('now', '-31 days'))`,
    ).run("nm000101", "1.0.0", "10.82901/nemar.nm000101.v1.0.0");
    db.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, created_at)
       VALUES (?, ?, ?, datetime('now', '-29 days'))`,
    ).run("nm000101", "1.0.1", "10.82901/nemar.nm000101.v1.0.1");

    const rows = runSweepQuery(db);
    expect(rows).toEqual([{ dataset_id: "nm000101", version: "1.0.1" }]);
  });

  test("excludes private, deleted, and repo-less datasets", () => {
    insertDataset(db, { dataset_id: "nm000201", visibility: "private" });
    insertDataset(db, { dataset_id: "nm000202", status: "deleted" });
    insertDataset(db, { dataset_id: "nm000203", github_repo: null });
    insertDataset(db, { dataset_id: "nm000204" });
    for (const id of ["nm000201", "nm000202", "nm000203", "nm000204"]) {
      db.prepare(
        `INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', ?)`,
      ).run(id, `10.82901/nemar.${id}.v1.0.0`);
    }

    const rows = runSweepQuery(db);
    expect(rows).toEqual([{ dataset_id: "nm000204", version: "1.0.0" }]);
  });

  test("returns newest versions first and carries the fix() inputs", () => {
    insertDataset(db, { dataset_id: "nm000210" });
    db.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, created_at)
       VALUES (?, '1.0.0', ?, datetime('now', '-2 days')),
              (?, '1.1.0', ?, datetime('now', '-1 days'))`,
    ).run(
      "nm000210",
      "10.82901/nemar.nm000210.v1.0.0",
      "nm000210",
      "10.82901/nemar.nm000210.v1.1.0",
    );

    const rows = db.prepare(MANIFEST_SWEEP_QUERY).all(MANIFEST_SWEEP_WINDOW) as Array<
      Record<string, unknown>
    >;
    expect(rows.map((r) => r.version)).toEqual(["1.1.0", "1.0.0"]);
    // The Finding.details bag the doctor fix() reads back must be complete.
    expect(rows[0]).toHaveProperty("doi", "10.82901/nemar.nm000210.v1.1.0");
    expect(rows[0]).toHaveProperty("github_repo", "https://github.com/nemarDatasets/nm000210");
    expect(rows[0]).toHaveProperty("concept_doi");
  });

  test("is bounded: LIMIT 50 is part of the pinned SQL", () => {
    // The bound is what keeps the daily cron inside the shared Workers
    // subrequest budget (one S3 GET per candidate). Pin it textually so a
    // refactor cannot silently unbound the sweep.
    expect(MANIFEST_SWEEP_QUERY).toMatch(/LIMIT 50\s*$/);
    expect(MANIFEST_SWEEP_WINDOW).toBe("-30 days");
  });
});
