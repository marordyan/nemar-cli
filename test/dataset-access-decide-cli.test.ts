/**
 * `nemar dataset access approve` and `deny` put the username in the request path as one step
 * (#2936): a name with a `/` is percent-encoded, and the empty string, `.` and `..`, which would
 * address another route, are refused before any request leaves.
 *
 * Driven through the real entry point (`bun run src/index.ts ...`) against the recording Bun.serve
 * stand-in of `test/helpers/isolated-cli.ts`.
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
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
import { nextTestDatasetId } from "../backend/test/helpers/fixture-ids";
import { type IsolatedCli, type RecordedRequest, startIsolatedCli } from "./helpers/isolated-cli";

setDefaultTimeout(60_000);

const DATASET = nextTestDatasetId();

function answer(req: RecordedRequest): Response {
  const decided = /^\/datasets\/[^/]+\/access-requests\/([^/]+)\/(approve|deny)$/.exec(req.path);
  if (req.method === "POST" && decided) {
    const username = decodeURIComponent(decided[1]);
    return Response.json({
      message: `stand-in: ${decided[2]} recorded for ${username}`,
      dataset_id: DATASET,
      username,
    });
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
}

let cli: IsolatedCli;
beforeAll(() => {
  cli = startIsolatedCli(answer);
});
afterAll(() => cli.stop());
beforeEach(() => cli.reset());

for (const verb of ["approve", "deny"] as const) {
  describe(`dataset access ${verb}`, () => {
    const flags = verb === "approve" ? ["--attest"] : [];
    test("control: a plain username is sent as is and the server's sentence is printed", async () => {
      const r = await cli.run(["dataset", "access", verb, "alice", DATASET, ...flags]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout + r.stderr).toContain(`stand-in: ${verb} recorded for alice`);
      expect(cli.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
        `POST /datasets/${DATASET}/access-requests/alice/${verb}`,
      ]);
    });

    test("a name with a slash is sent percent-encoded, as one path step", async () => {
      const r = await cli.run(["dataset", "access", verb, "a/b", DATASET, ...flags]);
      expect(r.exitCode).toBe(0);
      expect(cli.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
        `POST /datasets/${DATASET}/access-requests/a%2Fb/${verb}`,
      ]);
    });

    for (const bad of [".", "..", ""]) {
      test(`a username of ${JSON.stringify(bad)} is refused before any request`, async () => {
        // After `--`, so the argument reaches the command as typed.
        const r = await cli.run(["dataset", "access", verb, "--", bad, DATASET]);
        expect(r.exitCode).toBe(1);
        expect(cli.requests).toEqual([]);
        // Refused as the command's own answer, not reported as a failure that may be a bug.
        expect(r.stdout + r.stderr).toContain(`${JSON.stringify(bad)} is not a username.`);
        expect(r.stdout + r.stderr).not.toContain("attach the log");
      });
    }
  });
}
