/** CI TIER: process. Runs the real CLI against a loopback HTTP stand-in. */
import { expect, test } from "bun:test";
import { startIsolatedCli } from "./helpers/isolated-cli";

const REQUEST = ["dataset", "publish", "request", "nm000480"];

test.each([
  ["prints both upstream values without terminal escapes", true],
  ["omits the upstream line on older responses", false],
])("%s", async (_name, derived) => {
  const cli = startIsolatedCli(({ method, path }) => {
    if (method === "GET" && path === "/datasets/nm000480/publish/status") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    if (method === "POST" && path === "/datasets/nm000480/publish/request") {
      return Response.json({
        status: "requested",
        message: "Publication request submitted",
        dataset_id: "nm000480",
        ...(derived
          ? {
              upstream_source_derived: {
                previous: "10.5281/zenodo.11048928\u001b[31m",
                current: "10.5281/zenodo.11048929",
              },
            }
          : {}),
      });
    }
    return Response.json({ error: "Unexpected request" }, { status: 500 });
  });
  try {
    const run = await cli.runRaw(REQUEST);
    const output = run.stdout + run.stderr;
    expect(run.exitCode).toBe(0);
    expect(output).toContain("Publication request submitted");
    expect(output).not.toContain("[31m");
    if (derived) {
      expect(output).toContain(
        "The upstream source in your deposit attestation now matches SourceDatasets in dataset_description.json: 10.5281/zenodo.11048929 (it was 10.5281/zenodo.11048928).",
      );
    } else {
      expect(output).not.toContain("upstream source");
    }
  } finally {
    cli.stop();
  }
});
