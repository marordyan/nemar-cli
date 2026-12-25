/**
 * `nemar admin dataset doctor purge-gate <id>` (ADR 0173), and the exit code of a lifecycle command whose
 * purge of the data plane's cached public answer failed.
 *
 * The purge-gate command runs against the real backend (`startPublishCli`: the admin router behind
 * its real auth over bun:sqlite, in this process), and the Cloudflare API is a stand-in reached over
 * the wire through `NEMAR_CLOUDFLARE_API_URL`, so what the command reports is what the Worker answered.
 *
 * The unpublish and withdraw cases run against a recording stand-in (`startIsolatedCli`) that answers
 * with the 207 body the Worker gives when the flip succeeded and the purge did not: the execute path
 * of either needs GitHub, S3 and EZID, and is proven against stand-ins for those in
 * backend/test/unpublish.test.ts. What only the command can break is here: that it prints the failure
 * and exits 1.
 *
 * CI TIER: unit-pure. Hermetic: in-process backend and loopback stand-ins, the CLI spawned against them.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { __setGateRepurgeDelayForTests } from "../backend/src/services/public-gate";
import { type CliResult, startPublishCli } from "./helpers/admin-publish-cli";
import { type RecordedRequest, startIsolatedCli } from "./helpers/isolated-cli";

setDefaultTimeout(60_000);

const ADMIN_KEY = "purge-gate-cli-admin-key-0123456789abcdef0123456789ab";
const ID = "nm000732";
const KEY_URL = `https://data.nemar.org/__nemar-internal/public-gate/v1/${ID}`;

const output = (r: CliResult) => `${r.stdout}\n${r.stderr}`;

/** The JSON document a `--json` run printed, after any warning or confirmation text before it. */
// biome-ignore lint/suspicious/noExplicitAny: a printed document is read field by field
function jsonOf(stdout: string): any {
  const start = stdout.search(/^[[{]$/m);
  return JSON.parse(stdout.slice(start));
}

describe("nemar admin dataset doctor purge-gate", () => {
  const h = startPublishCli();
  let cloudflare: ReturnType<typeof Bun.serve>;
  const purgeBodies: unknown[] = [];
  let purgeStatus = 200;

  beforeAll(() => {
    cloudflare = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        purgeBodies.push(await req.json());
        return Response.json({ success: purgeStatus === 200 }, { status: purgeStatus });
      },
    });
    (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL =
      `http://127.0.0.1:${cloudflare.port}`;
  });

  afterAll(() => {
    (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL = undefined;
    __setGateRepurgeDelayForTests();
    cloudflare.stop(true);
    h.stop();
  });

  beforeEach(async () => {
    h.reset();
    await h.admin("gatecliadmin", ADMIN_KEY);
    h.setEnv({
      DATA_HOSTNAME: "data.nemar.org",
      CLOUDFLARE_CACHE_PURGE_TOKEN: "test-purge-token",
      CLOUDFLARE_ZONE_ID: "zone123",
    });
    purgeBodies.length = 0;
    purgeStatus = 200;
    // The backend's delayed second purge (ADR 0173) runs at once here, inside the request's waitUntil.
    __setGateRepurgeDelayForTests(0);
  });

  test("purges the dataset's gate key, then again as the delayed second purge, and exits 0", async () => {
    const r = await h.cli(["admin", "dataset", "doctor", "purge-gate", ID]);
    expect(r.exitCode).toBe(0);
    expect(output(r)).toContain(`Purged ${KEY_URL}`);
    expect(purgeBodies).toEqual([{ files: [KEY_URL] }, { files: [KEY_URL] }]);
  });

  test("--json prints the Worker's answer", async () => {
    const r = await h.cli(["admin", "dataset", "doctor", "purge-gate", ID, "--json"]);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      dataset_id: ID,
      key: KEY_URL,
      gate_purge: { status: "purged", attempts: 1 },
    });
  });

  test("a failed purge exits 1 and says so (MUTATION: answer 200 for a failed purge)", async () => {
    purgeStatus = 500;
    const r = await h.cli(["admin", "dataset", "doctor", "purge-gate", ID]);
    expect(r.exitCode).toBe(1);
    expect(output(r)).toContain("Gate purge failed");
    expect(purgeBodies.length).toBeGreaterThan(1);
  });

  test("without DATA_HOSTNAME nothing is cached: a skip, printed without a key (MUTATION: print the key)", async () => {
    h.setEnv({
      DATA_HOSTNAME: undefined,
      CLOUDFLARE_CACHE_PURGE_TOKEN: "test-purge-token",
      CLOUDFLARE_ZONE_ID: "zone123",
    });
    const r = await h.cli(["admin", "dataset", "doctor", "purge-gate", ID]);
    expect(r.exitCode).toBe(0);
    const lines = output(r)
      .split("\n")
      .map((l) => l.trim());
    expect(lines.some((l) => l.endsWith("Nothing to purge (no-edge-cache)"))).toBe(true);
    expect(output(r)).not.toContain("null");
    expect(output(r)).not.toContain("__nemar-internal");
    expect(purgeBodies).toEqual([]);
  });

  test("a mistyped id exits 1 before anything is sent", async () => {
    const r = await h.cli(["admin", "dataset", "doctor", "purge-gate", "nm12"]);
    expect(r.exitCode).toBe(1);
    expect(purgeBodies).toEqual([]);
  });
});

describe("a lifecycle command whose gate purge failed exits 1", () => {
  const PURGE_ERROR = `The data plane's cached public answer was not purged (HTTP 500); data.nemar.org can keep serving this dataset's files for up to 7 days. The change itself stands. Retry the purge with \`nemar admin dataset doctor purge-gate nm000999\` (it purges https://data.nemar.org/__nemar-internal/public-gate/v1/nm000999).`;

  /** The Worker's 207 for a flip that stood and a purge that did not. */
  const answer = (req: RecordedRequest): Response => {
    if (req.path === "/admin/datasets/nm000999/unpublish") {
      return Response.json(
        {
          dataset_id: "nm000999",
          dry_run: false,
          case: "published",
          visibility: { status: "ok" },
          publication_requests_reset: 1,
          dois_untouched: { concept: null, versions: 0 },
          gate_purge_error: PURGE_ERROR,
        },
        { status: 207 },
      );
    }
    if (req.path === "/admin/datasets/nm000999/withdraw") {
      return Response.json(
        {
          dataset_id: "nm000999",
          dry_run: false,
          visibility: { status: "ok" },
          dois: [],
          gate_purge_error: PURGE_ERROR,
        },
        { status: 207 },
      );
    }
    return Response.json({ error: "not stood in" }, { status: 500 });
  };
  const cli = startIsolatedCli(answer);
  afterAll(() => cli.stop());
  beforeEach(() => cli.reset());

  test("unpublish prints the purge failure, names the retry command, and exits 1", async () => {
    const r = await cli.run([
      "admin",
      "dataset",
      "unpublish",
      "nm000999",
      "--reason",
      "authors request",
      "--apply",
      "--yes",
    ]);
    expect(cli.requests.map((q) => q.path)).toEqual(["/admin/datasets/nm000999/unpublish"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("nemar admin dataset doctor purge-gate nm000999");
  });

  test("withdraw --json still exits 1 when the purge failed (review of #3035)", async () => {
    const r = await cli.run([
      "admin",
      "dataset",
      "withdraw",
      "nm000999",
      "--force",
      "--reason",
      "broken",
      "--apply",
      "--yes",
      "--json",
    ]);
    expect(cli.requests.map((q) => q.path)).toEqual(["/admin/datasets/nm000999/withdraw"]);
    expect(r.exitCode).toBe(1);
    expect(jsonOf(r.stdout)[0].result.gate_purge_error).toContain("purge-gate nm000999");
  });

  test("unpublish --json still exits 1 when the purge failed", async () => {
    const r = await cli.run([
      "admin",
      "dataset",
      "unpublish",
      "nm000999",
      "--reason",
      "authors request",
      "--apply",
      "--yes",
      "--json",
    ]);
    expect(r.exitCode).toBe(1);
    expect(jsonOf(r.stdout).gate_purge_error).toContain("purge-gate nm000999");
  });

  test("withdraw prints the purge failure and exits 1", async () => {
    const r = await cli.run([
      "admin",
      "dataset",
      "withdraw",
      "nm000999",
      "--force",
      "--reason",
      "broken",
      "--apply",
      "--yes",
    ]);
    expect(cli.requests.map((q) => q.path)).toEqual(["/admin/datasets/nm000999/withdraw"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("nemar admin dataset doctor purge-gate nm000999");
  });
});
