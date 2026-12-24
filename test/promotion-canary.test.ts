/**
 * `scripts/promotion-canary.ts` (#3322), run as a subprocess with real git-annex against the S3 stand-in and
 * dummy credentials: every check it makes passes where S3 answers as documented, a bucket that does not is
 * found out, and the fences refuse before any request. What Amazon answers is what the owner's run is for.
 *
 * CI TIER: process. No request leaves the machine.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { buildPublicAccessPolicy } from "../backend/src/services/bucket-policy";
import { CANARY_CHECKS, promotionCanaryProblem } from "../scripts/promotion-canary";
import { makeScratch } from "./helpers/annex-repo";
import { gitAnnexGate } from "./helpers/git-annex-gate";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

setDefaultTimeout(120_000);

const HAVE_GIT_ANNEX = gitAnnexGate("test/promotion-canary.test.ts");
const SCRIPT = join(import.meta.dir, "..", "scripts", "promotion-canary.ts");
const BUCKET = "canary-standin-bucket";
const ID = "xx090123";
const SECRET = "promotion-canary-secret-never-real";

const scratch = makeScratch("nemar-promotion-canary");
let s3: S3Standin;

beforeAll(() => {
  s3 = startS3Standin({ region: "us-east-2", modelChecksums: true });
});
afterAll(() => {
  s3.stop();
  scratch.cleanup();
});

async function canary(standin: S3Standin, ...args: string[]) {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", SCRIPT, "--bucket", BUCKET, "--dataset", ID, ...args],
    env: {
      PATH: process.env.PATH,
      HOME: scratch.root,
      TMPDIR: scratch.root,
      AWS_ACCESS_KEY_ID: "AKIASTANDINCANARY001",
      AWS_SECRET_ACCESS_KEY: SECRET,
      NEMAR_TEST_S3_ENDPOINT: standin.url,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(out + err).not.toContain(SECRET);
  return { exitCode, out, err };
}

test("the fences: production's bucket, a real dataset and a fixture are refused", () => {
  const args = { bucket: BUCKET, region: "us-east-2", dataset: ID };
  expect(promotionCanaryProblem(args)).toBeNull();
  expect(promotionCanaryProblem({ ...args, bucket: "nemar" })).toContain("production");
  for (const dataset of ["nm000103", "nm099999", "xx099900", "xx090000", "xx099999", ""]) {
    expect(promotionCanaryProblem({ ...args, dataset })).toContain("--dataset");
  }
  expect(promotionCanaryProblem({ ...args, largeGib: 5 })).toContain("--large-gib");
});

test("without --execute it sends nothing", async () => {
  const { exitCode, out } = await canary(s3);
  expect(exitCode).toBe(0);
  for (const words of CANARY_CHECKS) expect(out).toContain(words);
  expect(s3.log).toEqual([]);
});

describe.skipIf(!HAVE_GIT_ANNEX)("with --execute", () => {
  test("every check passes where S3 does what it documents", async () => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, []));
    const { exitCode, out, err } = await canary(s3, "--execute", "--large-gib", "0.02");
    expect(exitCode, out + err).toBe(0);
    expect(out.match(/: ok$/gm)).toHaveLength(CANARY_CHECKS.length);
    expect(out).toMatch(/one copy of 0\.02 GiB took/);
    // Only ever this dataset's two places.
    const outside = s3.keys(BUCKET, "").filter((k) => !/^(prepublish\/)?xx090123\//.test(k));
    expect(outside).toEqual([]);

    // A second run over what is left refuses at once.
    const again = await canary(s3, "--execute");
    expect(again.exitCode).toBe(1);
    expect(again.out).toContain("UNEXPECTED, there are objects under");
  });

  test("a bucket that keeps no checksums is found out", async () => {
    const poor = startS3Standin({ region: "us-east-2" });
    try {
      const { exitCode, out } = await canary(poor, "--execute");
      expect(exitCode).toBe(1);
      expect(out).toContain("UNEXPECTED, it stopped");
    } finally {
      poor.stop();
    }
  });
});
