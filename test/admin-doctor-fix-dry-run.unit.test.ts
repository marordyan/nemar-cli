/**
 * `nemar admin dataset doctor fix` is a dry run unless `--apply` is given (ADR 0135, the admin
 * tree restructure). Driven through the real entry point against a local Bun.serve stand-in that
 * is the account's stored apiUrl and records every request body, so a run that wrote anything
 * shows up as a fix request without `dry_run`.
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 */

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { startIsolatedCli } from "./helpers/isolated-cli";

setDefaultTimeout(30_000);

const FINDING = { dataset_id: "nm000213", version: "1.0.0" };
let fixStatus: "fixed" | "failed" | "resolved" = "fixed";
let scanFindings = [FINDING];
let scanFailure = false;

const cli = startIsolatedCli(({ path, body }) => {
  if (path === "/admin/doctor/scan") {
    if (scanFailure) return Response.json({ error: "scan unavailable" }, { status: 503 });
    return Response.json({
      scanned: ["missing-manifest"],
      results: {
        "missing-manifest": {
          description: "stand-in",
          count: scanFindings.length,
          findings: scanFindings,
        },
      },
    });
  }
  if (path === "/admin/doctor/fix" && body?.dry_run === true) {
    return Response.json({
      check: "missing-manifest",
      dry_run: true,
      would_fix: scanFindings.length,
      findings: scanFindings,
    });
  }
  if (path === "/admin/doctor/fix") {
    return Response.json({
      check: "missing-manifest",
      total: fixStatus === "resolved" ? 0 : 1,
      fixed: fixStatus === "fixed" ? 1 : 0,
      skipped: 0,
      failed: fixStatus === "failed" ? 1 : 0,
      results: fixStatus === "resolved" ? [] : [{ ...FINDING, status: fixStatus }],
    });
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
});

afterAll(() => cli.stop());
beforeEach(() => {
  cli.reset();
  fixStatus = "fixed";
  scanFindings = [FINDING];
  scanFailure = false;
});

const fix = (...extra: string[]) =>
  cli.run(["admin", "dataset", "doctor", "fix", "missing-manifest", ...extra]);

describe("admin dataset doctor fix", () => {
  test("without --apply it lists what would be fixed and sends only a dry run", async () => {
    const r = await fix();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Would fix 1 finding(s) for missing-manifest");
    expect(r.stdout).toContain("Re-run with --apply to fix.");
    expect(cli.requests).toEqual([
      {
        method: "POST",
        path: "/admin/doctor/fix",
        body: { check: "missing-manifest", dry_run: true },
      },
    ]);
  });

  test("the old --dry-run spelling is still a dry run", async () => {
    const r = await fix("--dry-run");
    expect(r.exitCode).toBe(0);
    expect(cli.requests.map((q) => q.body?.dry_run)).toEqual([true]);
  });

  test("--apply scans, then fixes each dataset", async () => {
    const r = await fix("--apply");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("1 finding(s) to fix");
    expect(r.stdout).toContain("fixed   nm000213");
    expect(r.stdout).toContain("1 fixed");
    expect(cli.requests).toEqual([
      { method: "POST", path: "/admin/doctor/scan", body: { check: "missing-manifest" } },
      {
        method: "POST",
        path: "/admin/doctor/fix",
        body: { check: "missing-manifest", dataset_id: "nm000213" },
      },
    ]);
  });

  test("--apply --json writes only one JSON document to stdout", async () => {
    const r = await fix("--apply", "--json");
    expect(r.exitCode).toBe(0);
    const document = JSON.parse(r.stdout);
    expect(document).toMatchObject({ check: "missing-manifest", total: 1, fixed: 1 });
    expect(document.results).toHaveLength(1);
    expect(document.results[0]).toMatchObject({ status: "fixed" });
    expect(r.stdout).not.toContain("finding(s) to fix");
    expect(r.stdout).not.toContain("fixed   nm000213");
  });

  test("--apply --json prints one document and exits non-zero when a fix fails", async () => {
    fixStatus = "failed";
    const r = await fix("--apply", "--json");
    expect(r.exitCode).toBe(1);
    const document = JSON.parse(r.stdout);
    expect(document).toMatchObject({ check: "missing-manifest", total: 1, fixed: 0, failed: 1 });
    expect(document.results).toHaveLength(1);
    expect(document.results[0]).toMatchObject({ status: "failed" });
  });

  test("--apply --json counts a finding healed between scan and fix without progress text", async () => {
    fixStatus = "resolved";
    const r = await fix("--apply", "--json");
    expect(r.exitCode).toBe(0);
    const document = JSON.parse(r.stdout);
    expect(document).toMatchObject({ check: "missing-manifest", total: 1, resolved: 1 });
    expect(document.results).toEqual([]);
    expect(r.stdout).not.toContain("healed between the scan and its fix turn");
  });

  test("--apply still reports a finding healed between scan and fix in the human summary", async () => {
    fixStatus = "resolved";
    const r = await fix("--apply");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("healed between the scan and its fix turn");
  });

  test("--apply --json emits the complete zero-count document when there is nothing to fix", async () => {
    scanFindings = [];
    const r = await fix("--apply", "--json");
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      check: "missing-manifest",
      total: 0,
      fixed: 0,
      skipped: 0,
      failed: 0,
      resolved: 0,
      results: [],
    });
  });

  test("--apply --json emits one JSON error document when the scan fails", async () => {
    scanFailure = true;
    const r = await fix("--apply", "--json");
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout).error).toContain("scan unavailable");
  });

  test("--apply keeps scan failures on stderr in the human path", async () => {
    scanFailure = true;
    const r = await fix("--apply");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("Doctor scan failed");
    expect(r.stderr).toContain("scan unavailable");
    expect(r.stdout).toBe("");
  });

  test("--apply with --dry-run is refused before any request", async () => {
    const r = await fix("--apply", "--dry-run");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("pass --apply or --dry-run, not both");
    expect(cli.requests).toEqual([]);
  });

  test("help names --apply and hides --dry-run", async () => {
    const r = await cli.run(["admin", "dataset", "doctor", "fix", "--help"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("--apply");
    expect(r.stdout).not.toContain("--dry-run");
  });
});
