/**
 * CI TIER: process. The CLI is spawned against the REAL admin router served on a loopback port.
 *
 * `nemar admin storage policy rewrite [--dry-run] [--json]` (ADR 0145, amendment of 2026-12-10): the
 * bucket policy's derivative carve-outs rebuilt from the database on demand. The API is the real admin
 * router (its authentication and admin check) over bun:sqlite with every migration applied, the account a
 * real hashed key; S3 is the local stand-in that holds the policy (reached through `S3_ENDPOINT_URL` in a
 * test environment). What is asserted is what the command prints and what the stand-in holds afterwards.
 * The child gets an environment built from nothing, so no other override can reach past the loopback API.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  areDerivativesClosed,
  buildPublicAccessPolicy,
  closedDerivativesArn,
  derivativesArn,
  listDerivativeCarveOuts,
  listPrivateDatasets,
  policyByteSize,
  withDerivativeCarveOuts,
  withExactDerivativeCarveOuts,
} from "../backend/src/services/bucket-policy";
import { hashApiKey } from "../backend/src/services/token";
import type { Bindings } from "../backend/src/types/bindings";
import { freshDb, realD1 } from "../backend/test/helpers/d1";
import { makePrQueueApp } from "../backend/test/helpers/pr-queue-app";
import {
  type S3ManifestStandin,
  startS3ManifestStandin,
} from "../backend/test/helpers/s3-manifest-standin";
import {
  STORAGE_POLICY_REWRITE_AUDIT_ACTION,
  storagePolicyRewriteResponseSchema,
} from "../shared/contract/storage-policy";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";

const CLI = join(import.meta.dir, "../src/index.ts");
const BUCKET = "nemar-dev";
const ADMIN_KEY = "cli-storage-admin-key-0123456789abcdef0123456789abcdef";
const MEMBER_KEY = "cli-storage-member-key-0123456789abcdef0123456789abcdef";

let s3: S3ManifestStandin;
let db: Database;
let configDir: string;
let apiServer: ReturnType<typeof Bun.serve>;
const handle = makePrQueueApp();

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "ASIASTANDINONLY00000",
    AWS_SECRET_ACCESS_KEY: "standin-secret-never-real",
    S3_ENDPOINT_URL: s3.url,
  } as Bindings;
}

beforeAll(() => {
  apiServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/notices") return Response.json({ notices: [] });
      return handle(req, env());
    },
  });
});

afterAll(() => {
  apiServer.stop(true);
});

async function seedAccount(username: string, role: string, key: string): Promise<number> {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
     VALUES (?, ?, 'x', 'approved', ?, 1, 1)`,
    [username, `${username}@example.org`, role],
  );
  const row = db.query("SELECT id FROM users WHERE username = ?").get(username) as { id: number };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    row.id,
    await hashApiKey(key),
    key.slice(0, 8),
  );
  return row.id;
}

let adminId = 0;

function seedDataset(id: string, tier: string, visibility: "public" | "private"): void {
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, license_tier)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    [id, `Dataset ${id}`, adminId, `nemarDatasets/${id}`, visibility, tier],
  );
}

function useKey(key: string): void {
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ activeAccount: "local", accounts: { local: { apiKey: key } } }),
  );
}

beforeEach(async () => {
  s3 = startS3ManifestStandin();
  db = freshDb();
  configDir = mkdtempSync(join(tmpdir(), "nemar-storage-policy-cli-"));
  adminId = await seedAccount("clistorageadmin", "admin", ADMIN_KEY);
  await seedAccount("clistoragemember", "user", MEMBER_KEY);
  useKey(ADMIN_KEY);
  // nm099990 and nm099991 public with a tier that keeps their derivatives private, nm099992
  // public with an attribution license, nm099993 private; the live policy carries a stale
  // entry for nm099994, whose tier is no longer one of the two.
  seedDataset("nm099990", "unknown", "public");
  seedDataset("nm099991", "noderiv", "public");
  seedDataset("nm099992", "attribution", "public");
  seedDataset("nm099993", "unknown", "private");
  seedDataset("nm099994", "public", "public");
  s3.setBucketPolicy(
    withDerivativeCarveOuts(buildPublicAccessPolicy(BUCKET, ["nm099993"]), BUCKET, ["nm099994"]),
  );
});

afterEach(() => {
  s3.stop();
  rmSync(configDir, { recursive: true, force: true });
});

async function cli(args: string[]): Promise<{ exit: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, "--no-env-file", "run", CLI, "admin", "storage", "policy", ...args],
    {
      env: {
        PATH: process.env.PATH,
        HOME: configDir,
        TMPDIR: configDir,
        NEMAR_CONFIG_DIR: configDir,
        NEMAR_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        [API_URL_OVERRIDE_ENV]: apiServer.url.origin,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exit, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exit, stdout, stderr };
}

const puts = () => s3.log.filter((r) => r.method === "PUT").length;

/** The private nm099993 and the fewest sparse private ids for which `over` holds. */
function padded(over: (p: ReturnType<typeof buildPublicAccessPolicy>) => boolean) {
  const sparse = (n: number) =>
    Array.from({ length: n }, (_, i) => `on${String(i * 10).padStart(6, "0")}`);
  let n = 0;
  while (!over(buildPublicAccessPolicy(BUCKET, ["nm099993", ...sparse(n)]))) n++;
  return buildPublicAccessPolicy(BUCKET, ["nm099993", ...sparse(n)]);
}

function auditRows(): { details: string; user_id: number }[] {
  return db
    .query("SELECT details, user_id FROM audit_log WHERE action = ?")
    .all(STORAGE_POLICY_REWRITE_AUDIT_ACTION) as { details: string; user_id: number }[];
}

describe("nemar admin storage policy rewrite", () => {
  test("--dry-run --json prints the contract's answer and writes nothing", async () => {
    const before = s3.getBucketPolicy();
    const r = await cli(["rewrite", "--dry-run", "--json"]);
    expect(r.exit).toBe(0);
    const res = storagePolicyRewriteResponseSchema.parse(JSON.parse(r.stdout));
    expect(res).toMatchObject({
      dry_run: true,
      bucket: BUCKET,
      added: ["nm099990", "nm099991"],
      removed: ["nm099994"],
      entries: 2,
      closed: false,
      cap_bytes: 20480,
      fits: true,
      written: false,
    });
    expect(res.bytes_before).toBe(policyByteSize(before as never));
    expect(res.bytes_after).toBeGreaterThan(res.bytes_before as number);
    expect(puts()).toBe(0);
    expect(s3.getBucketPolicy()).toEqual(before);
    expect(auditRows()).toEqual([]);
  });

  test("--dry-run says what it would change in words", async () => {
    const r = await cli(["rewrite", "--dry-run"]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("[dry run] would add 2, would remove 1 derivative entries");
    expect(r.stdout).toContain("  + nm099990");
    expect(r.stdout).toContain("  - nm099994");
    expect(r.stdout).toContain("Dry run: nothing was written.");
    expect(puts()).toBe(0);
  });

  test("without --dry-run it writes the entries and audits counts only", async () => {
    const r = await cli(["rewrite", "--json"]);
    expect(r.exit).toBe(0);
    const res = storagePolicyRewriteResponseSchema.parse(JSON.parse(r.stdout));
    expect(res.written).toBe(true);
    const stored = s3.getBucketPolicy() as never;
    expect(listDerivativeCarveOuts(stored, BUCKET)).toEqual(["nm099990", "nm099991"]);
    expect(listPrivateDatasets(stored, BUCKET)).toEqual(["nm099993"]);
    expect(JSON.stringify(stored)).toContain(derivativesArn(BUCKET, "nm099991"));
    expect(res.bytes_after).toBe(policyByteSize(stored));
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe(adminId);
    expect(JSON.parse(rows[0]?.details ?? "{}")).toEqual({
      added: 2,
      removed: 1,
      entries: 2,
      closed: false,
      adds_prepublish: false,
      bytes_before: res.bytes_before,
      bytes_after: res.bytes_after,
    });
    expect(rows[0]?.details).not.toContain("nm0999");

    // Run again: the entries are current, so nothing is written or audited.
    const again = await cli(["rewrite"]);
    expect(again.exit).toBe(0);
    expect(again.stdout).toContain("Nothing to write: the entries were already current.");
    expect(puts()).toBe(1);
    expect(auditRows()).toHaveLength(1);
  });

  test("a member's key is refused and nothing is read or written", async () => {
    useKey(MEMBER_KEY);
    const r = await cli(["rewrite", "--dry-run", "--json"]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toBe("");
    expect(s3.log).toHaveLength(0);
  });

  test("exact entries that do not fit are written as the closed entry, and the answer says so", async () => {
    s3.setBucketPolicy(
      padded(
        (p) =>
          policyByteSize(withExactDerivativeCarveOuts(p, BUCKET, ["nm099990", "nm099991"])) > 20480,
      ),
    );
    const dry = await cli(["rewrite", "--dry-run"]);
    expect(dry.exit).toBe(0);
    expect(dry.stdout).toContain("one closed entry keeps every derivative folder private");
    expect(puts()).toBe(0);
    const r = await cli(["rewrite", "--json"]);
    expect(r.exit).toBe(0);
    const res = storagePolicyRewriteResponseSchema.parse(JSON.parse(r.stdout));
    expect(res).toMatchObject({ closed: true, entries: 0, fits: true, written: true });
    expect(areDerivativesClosed(s3.getBucketPolicy() as never, BUCKET)).toBe(true);
  });

  test("dataset carve-outs and the closed entry past the cap are refused with policy_full, exit 1, nothing written", async () => {
    s3.setBucketPolicy(
      padded((p) => {
        const stmt = p.Statement[0];
        const arns = [...(stmt?.NotResource as string[]), closedDerivativesArn(BUCKET)];
        return JSON.stringify({ ...p, Statement: [{ ...stmt, NotResource: arns }] }).length > 20480;
      }),
    );
    const r = await cli(["rewrite", "--json"]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("policy_full");
    expect(puts()).toBe(0);
    expect(auditRows()).toEqual([]);
  });
});
