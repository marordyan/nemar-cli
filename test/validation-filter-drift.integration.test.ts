/**
 * The vendored copy of the central validation workflow still matches the deployed one (#1866).
 *
 * validation-filter-copy.unit.test.ts holds scripts/validator/compare-gating.sh to
 * test/fixtures/validation-filter/run-bids-validation.yml. That only guards the script if the
 * fixture is what nemarDatasets/.github really runs, so the live case reads the deployed workflow
 * from main and compares the gate in it (the validator flags, the pointer collection and the
 * classification, as test/helpers/validation-filter.ts defines them) with the fixture's.
 *
 * BLAST RADIUS, and why the live case is gated. It reads a file in another repository, so it goes
 * red when that repository changes the filter (a legitimate change that needs the fixture and the
 * script updated, not a fault in whatever PR happens to run it) and when the CDN blips. Run on
 * every PR into dev, it would turn unrelated PRs red for either. So it runs only where a failure
 * has an owner: in the scheduled "Nightly Tests" workflow, which runs every test file against dev
 * and opens a tracking issue on failure, or when NEMAR_VALIDATION_DRIFT_LIVE=1 is set by hand.
 * Every other run skips it with that reason. A read gets one retry on a network error or a 5xx.
 * A change in the central filter therefore shows up the next night, not on a PR.
 *
 * The stand-in cases serve files from a local Bun.serve and run everywhere, so the comparison
 * itself is proved without the network: it reports a changed filter, an unrelated change is
 * ignored, a flaky read is retried, and a failed read is a failure, not "no drift".
 *
 * CI TIER: integration (network).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { allowLiveHosts } from "./helpers/network-guard";
import {
  CENTRAL_WORKFLOW_URL,
  extractFilterSurface,
  fetchWorkflow,
  surfaceDifferences,
} from "./helpers/validation-filter";

const VENDORED = join(import.meta.dir, "fixtures/validation-filter/run-bids-validation.yml");
const vendoredText = readFileSync(VENDORED, "utf-8");
const vendored = extractFilterSurface(vendoredText);

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

/** Serve these bodies by path on a loopback port; returns the base URL. */
function serve(routes: Record<string, { status: number; body: string }>): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const route = routes[new URL(request.url).pathname];
      return route
        ? new Response(route.body, { status: route.status })
        : new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

// GITHUB_WORKFLOW is the name GitHub Actions gives the running workflow.
const liveRun =
  process.env.NEMAR_VALIDATION_DRIFT_LIVE === "1" ||
  process.env.GITHUB_WORKFLOW === "Nightly Tests";
if (liveRun) {
  allowLiveHosts(["raw.githubusercontent.com"], "Compare the deployed validation workflow.");
}

describe("the deployed validation workflow", () => {
  // Skipped with a reason on a pull request: see BLAST RADIUS in the header.
  test.skipIf(!liveRun)(
    "has the same annex filter as the vendored copy",
    async () => {
      const central = extractFilterSurface(await fetchWorkflow(CENTRAL_WORKFLOW_URL));
      expect(
        surfaceDifferences(central, vendored),
        "nemarDatasets/.github changed the annex filter: copy its run-bids-validation.yml over test/fixtures/validation-filter/ and follow the change in scripts/validator/compare-gating.sh",
      ).toEqual([]);
    },
    60_000,
  );
});

describe("the drift check itself", () => {
  test("reads a workflow over HTTP and finds no drift in an identical copy", async () => {
    const base = serve({ "/wf.yml": { status: 200, body: vendoredText } });
    const served = extractFilterSurface(await fetchWorkflow(`${base}/wf.yml`));
    expect(surfaceDifferences(served, vendored)).toEqual([]);
  });

  test("reports a changed jq line, a changed find expression and changed flags", async () => {
    const edits: [string, string][] = [
      ['elif $c == "FILE_READ" then "skipped"', 'elif $c == "FILE_READ" then "annex_real"'],
      ["-size -1024c", "-size -4096c"],
      ["--ignoreWarnings --max-rows -1", "--ignoreWarnings"],
    ];
    for (const [from, to] of edits) {
      expect(vendoredText).toContain(from);
      const base = serve({ "/wf.yml": { status: 200, body: vendoredText.replace(from, to) } });
      const served = extractFilterSurface(await fetchWorkflow(`${base}/wf.yml`));
      expect(surfaceDifferences(served, vendored), from).not.toEqual([]);
    }
  });

  test("ignores a change outside the gate", async () => {
    const base = serve({
      "/wf.yml": {
        status: 200,
        body: vendoredText.replace("timeout-minutes: 120", "timeout-minutes: 60"),
      },
    });
    const served = extractFilterSurface(await fetchWorkflow(`${base}/wf.yml`));
    expect(surfaceDifferences(served, vendored)).toEqual([]);
  });

  test("a file that cannot be read is an error, not an absence of drift", async () => {
    const base = serve({ "/wf.yml": { status: 500, body: "boom" } });
    await expect(fetchWorkflow(`${base}/wf.yml`, 0)).rejects.toThrow(/answered 500/);
    await expect(fetchWorkflow(`${base}/missing.yml`, 0)).rejects.toThrow(/answered 404/);
  });

  test("a 5xx answer is tried once more, and a 404 is not", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        seen.push(path);
        if (path === "/flaky.yml") {
          return seen.filter((p) => p === path).length === 1
            ? new Response("busy", { status: 503 })
            : new Response(vendoredText);
        }
        return new Response("gone", { status: 404 });
      },
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    expect(await fetchWorkflow(`${base}/flaky.yml`, 0)).toBe(vendoredText);
    expect(seen.filter((p) => p === "/flaky.yml")).toHaveLength(2);
    await expect(fetchWorkflow(`${base}/gone.yml`, 0)).rejects.toThrow(/answered 404/);
    expect(seen.filter((p) => p === "/gone.yml")).toHaveLength(1);
  });

  test("a network error is tried once more, then reported", async () => {
    // A port that was just closed refuses the connection.
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const url = `http://127.0.0.1:${closed.port}/wf.yml`;
    closed.stop(true);
    await expect(fetchWorkflow(url, 0)).rejects.toThrow(/could not be reached/);
  });
});
