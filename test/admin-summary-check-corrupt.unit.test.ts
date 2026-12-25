/**
 * `nemar admin fleet summary check` shows a summary.json that exists but cannot be parsed as
 * `corrupt` (#631), counts it in its own total, and never dispatches it: a re-run of
 * generate-manifest does not clear a corrupt writer. Driven through the real entry point against
 * a recording Bun.serve stand-in.
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 */

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { startIsolatedCli } from "./helpers/isolated-cli";

setDefaultTimeout(30_000);

const row = (id: string, state: Record<string, unknown>) => ({
  dataset_id: id,
  version: "1.0.0",
  doi: `10.82901/nemar.${id}.v1.0.0`,
  concept_doi: null,
  state,
});

let COVERAGE: Record<string, unknown> = {}; // set per test by `serve`
const BASE_COVERAGE = {
  generated_at: "2026-12-02T00:00:00Z",
  target_schema: "1.1",
  totals: { versions: 3, ok: 0, stale: 1, missing: 0, corrupt: 1, error: 1 },
  versions: [
    row("nm000901", { kind: "stale", schema_version: "1.0" }),
    row("nm000902", {
      kind: "corrupt",
      reason: "invalid JSON: Unexpected token '<'",
      preview: "<html><body>InternalError</body></html>",
    }),
    row("nm000903", { kind: "error", status: 0, message: "S3 503" }),
  ],
};

COVERAGE = BASE_COVERAGE;

const cli = startIsolatedCli(({ path }) => {
  if (path === "/admin/summary/coverage") return Response.json(COVERAGE);
  if (path === "/admin/manifest/dispatch") {
    return Response.json({ dispatched: true, dataset_id: "nm000901", version: "1.0.0" });
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
});
afterAll(() => cli.stop());
beforeEach(() => {
  cli.reset();
  COVERAGE = BASE_COVERAGE;
});

describe("admin fleet summary check, corrupt rows (#631)", () => {
  test("the table labels a corrupt row as corrupt, with its reason and a preview, not as error", async () => {
    const r = await cli.run(["admin", "fleet", "summary", "check"]);
    expect(r.exitCode).toBe(0);
    const corruptLine = r.stdout.split("\n").find((l) => l.includes("nm000902")) ?? "";
    expect(corruptLine).toContain("corrupt");
    expect(corruptLine).toContain("invalid JSON");
    expect(corruptLine).toContain("<html><body>InternalError</body></html>");
    expect(corruptLine).not.toContain("error");
    const errorLine = r.stdout.split("\n").find((l) => l.includes("nm000903")) ?? "";
    expect(errorLine).toContain("error ?: S3 503");
  });

  test("the totals line counts corrupt on its own and the footer says --apply skips it", async () => {
    const r = await cli.run(["admin", "fleet", "summary", "check"]);
    expect(r.stdout).toContain("corrupt=1");
    expect(r.stdout).toContain("error=1");
    expect(r.stderr).toContain("--apply does not dispatch these");
  });

  test("--match recomputes a corrupt total from the filtered rows", async () => {
    const r = await cli.run(["admin", "fleet", "summary", "check", "--id", "nm000902"]);
    expect(r.stdout).toContain("Total: 1");
    expect(r.stdout).toContain("corrupt=1");
    expect(r.stdout).toContain("error=0");
  });

  test("--apply --yes dispatches the stale row only, never the corrupt one", async () => {
    const r = await cli.run(["admin", "fleet", "summary", "check", "--apply", "--yes"]);
    expect(r.exitCode).toBe(0);
    const dispatches = cli.requests.filter((q) => q.path === "/admin/manifest/dispatch");
    expect(dispatches.map((q) => q.body)).toEqual([
      { dataset_id: "nm000901", version: "1.0.0", skip_canary: false },
    ]);
  });

  test("--apply on a corrupt row alone dispatches nothing", async () => {
    const r = await cli.run([
      "admin",
      "fleet",
      "summary",
      "check",
      "--apply",
      "--yes",
      "--id",
      "nm000902",
    ]);
    expect(r.stdout).toContain("Nothing to dispatch");
    expect(cli.requests.filter((q) => q.path === "/admin/manifest/dispatch")).toEqual([]);
  });

  test("an ESC or C1 control byte in a reason or preview never reaches stdout", async () => {
    COVERAGE = {
      ...BASE_COVERAGE,
      totals: { versions: 1, ok: 0, stale: 0, missing: 0, corrupt: 1, error: 0 },
      versions: [
        row("nm000904", {
          kind: "corrupt",
          reason: "invalid JSON: Unrecognized token '\u001b[31m' \u009b2J",
          preview: "\u001b]0;pwned\u0007\u009b2Jstart",
        }),
      ],
    };
    const r = await cli.runRaw(["admin", "fleet", "summary", "check"]);
    expect(r.exitCode).toBe(0);
    const line = r.stdout.split("\n").find((l) => l.includes("nm000904")) ?? "";
    expect(line).toContain("Unrecognized token");
    expect(line).toContain("start");
    // The child has no color (no TTY, no FORCE_COLOR), so any control byte in stdout came from
    // the S3 object, not from chalk.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
    expect(r.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  });

  test("totals from a backend without a corrupt key print corrupt=0, never undefined", async () => {
    COVERAGE = {
      ...BASE_COVERAGE,
      totals: { versions: 1, ok: 0, stale: 1, missing: 0, error: 0 },
      versions: [row("nm000901", { kind: "stale", schema_version: "1.0" })],
    };
    const r = await cli.run(["admin", "fleet", "summary", "check"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain("undefined");
    expect(r.stdout).toContain("corrupt=0");
    expect(r.stdout).not.toContain("--apply does not dispatch these");
  });
});
