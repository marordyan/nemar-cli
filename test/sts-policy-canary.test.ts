/**
 * `scripts/sts-policy-canary.ts` (#941), run as a subprocess with real git-annex against the S3
 * stand-in and dummy credentials: the line it prints for each probe, what it wrote and where, the
 * fences that refuse before any request, the guards on anything that could create a bucket, and
 * that no credential reaches its output.
 *
 * The stand-in has no policy: it answers what an unrestricted caller would see, and a version 1
 * list and HeadBucket with 501, which it does not implement. What Amazon answers under a session
 * policy is what the owner's run of the canary is for. A refusal is injected where a test needs
 * one.
 *
 * CI TIER: unit-pure. It starts the script and git-annex against a loopback S3 stand-in; it needs
 * no live backend, no database and no network beyond loopback.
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
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, which } from "bun";
import { ABSENT_DATASET_ID } from "../backend/src/services/datasetId";
import { generateDownloadPolicy, generateUploadPolicy } from "../backend/src/services/sts";
import {
  DEFAULT_OTHER_DATASET_ID,
  PRODUCTION_BUCKET,
  bucketBaseUrl,
  canaryArgsProblem,
  canaryKeys,
  canaryProbes,
  sessionFrom,
  testEndpointProblem,
} from "../scripts/sts-policy-canary";
import { storageRoot } from "../shared/storage-location";
import { makeScratch } from "./helpers/annex-repo";
import { startS3PolicyFront } from "./helpers/s3-policy-front";
import { toolOrFail } from "./scrub/helpers/require-tools";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

setDefaultTimeout(240_000);

const annexInstalled = toolOrFail("git-annex", which("git-annex") !== null);
if (!annexInstalled)
  console.log("[sts-policy-canary] run tests skipped: git-annex is not installed");

const REPO_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "sts-policy-canary.ts");
const BUCKET = "canary-standin-bucket";
const PREFIX = "nm099999/objects";
const RUN = "run-1";
const FOLDER = `${PREFIX}/canary/${RUN}/`;
const OUTSIDE = `nm099999/sts-policy-canary-outside/${RUN}`;
const PRESET = `${PREFIX}/canary/${RUN}-preset/`;
const SESSION = {
  AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
  AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForPolicyCanary",
  AWS_SESSION_TOKEN: "dummy-session-token-for-policy-canary",
};
const ARGS = { bucket: BUCKET, region: "us-east-2", prefix: PREFIX, run: RUN };

const scratch = makeScratch("sts-policy-canary");
let s3: S3Standin;

beforeAll(() => {
  s3 = startS3Standin({ region: "us-east-2" });
  mkdirSync(join(scratch.root, "home"), { recursive: true });
});

afterAll(() => {
  s3?.stop();
  scratch.cleanup();
});

beforeEach(() => {
  s3.restore(new Map());
  s3.clearFaults();
  s3.log.length = 0;
});

/** Run the script with an environment built from nothing. */
async function canary(
  argv: string[],
  extra: Record<string, string> = SESSION,
  endpoint: string | null = s3.url,
): Promise<{ exitCode: number; stdout: string; all: string }> {
  const proc = spawn({
    cmd: ["bun", "run", SCRIPT, ...argv],
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(scratch.root, "home"),
      NO_COLOR: "1",
      ...(endpoint ? { NEMAR_TEST_S3_ENDPOINT: endpoint } : {}),
      ...extra,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, all: `${stdout}\n${stderr}` };
}

const argv = (over: Partial<typeof ARGS> = {}, ...rest: string[]) => {
  const a = { ...ARGS, ...over };
  return [
    "--bucket",
    a.bucket,
    "--region",
    a.region,
    "--prefix",
    a.prefix,
    "--run",
    a.run,
    ...rest,
  ];
};

/** The numbered probe lines of an output, without their numbers. */
const probeLines = (stdout: string) =>
  stdout
    .split("\n")
    .filter((l) => /^\s?\d+\. /.test(l))
    .map((l) => l.replace(/^\s?\d+\. /, ""));

/** S3 refuses the one write aimed outside the prefix, as every candidate policy must. */
const refuseOutside = () =>
  s3.inject("PutObject", { code: "AccessDenied", status: 403, key: OUTSIDE });

describe("the arguments and the fences", () => {
  test("--help prints the usage and exits 0 with no credentials", async () => {
    const r = await canary(["--help"], {}, null);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Usage: bun run scripts/sts-policy-canary.ts");
  });

  test("without the required arguments it exits 1 and names what is missing", async () => {
    const r = await canary(["--bucket", BUCKET], {}, null);
    expect(r.exitCode).toBe(1);
    expect(r.all).toContain("Missing: --region, --prefix.");
    expect(s3.log).toEqual([]);
  });

  test("a live dataset's prefix is refused before any request", async () => {
    const r = await canary(argv({ prefix: "nm000103/objects" }, "--execute"));
    expect(r.exitCode).toBe(1);
    expect(r.all).toContain("Refused: --prefix must name nm099999 or an xx sandbox dataset");
    expect(r.all).toContain("nm000103 is neither");
    expect(s3.log).toEqual([]);
  });

  test("the guard: only the fixture or a sandbox dataset, only <id>/objects", () => {
    const problem = (prefix: string) =>
      canaryArgsProblem({ ...ARGS, prefix, otherDataset: "nm099900" });
    expect(problem("nm099999/objects")).toBeNull();
    expect(problem("xx000042/objects")).toBeNull();
    expect(problem("xx099899/objects")).toBeNull();
    // The exemplar fleet is permanent, and every other nm, on and ds id is somebody's dataset.
    for (const id of ["xx099900", "xx099999", "nm000103", "nm099998", "on004362", "ds004362"]) {
      expect(problem(`${id}/objects`)).toContain("is neither");
    }
    for (const prefix of [
      "nm099999/objects/",
      "nm099999/objects/sub",
      "nm099999",
      "nm099999/zarr",
      "xx900001/objects/../../nm000103/objects",
      "NM099999/objects",
      "nm099999/Objects",
      "nm099999%2Fobjects",
      "nm099999/objects%2F..%2F..%2Fnm000103",
      "%6Em099999/objects",
      " nm099999/objects",
      "",
    ]) {
      expect(problem(prefix)).toContain("--prefix must be <dataset id>/objects");
    }
    expect(canaryArgsProblem({ ...ARGS, otherDataset: "nm099999" })).toContain("must differ");
    expect(canaryArgsProblem({ ...ARGS, run: "a/b", otherDataset: "nm099900" })).toContain("--run");
    expect(
      canaryArgsProblem({ ...ARGS, bucket: "Bad_Bucket", otherDataset: "nm099900" }),
    ).toContain("--bucket");
  });

  test("production's bucket is refused unless the owner says so, and its name is the Worker's", async () => {
    // The name the canary refuses is the one production's Worker is configured with: the first
    // S3_BUCKET of backend/wrangler-sccn.toml, in [vars], before any [env.*] table.
    const toml = readFileSync(join(REPO_ROOT, "backend", "wrangler-sccn.toml"), "utf8");
    const production = toml.slice(toml.indexOf("\n[vars]"), toml.indexOf("\n[env."));
    const names = [...production.matchAll(/^S3_BUCKET = "([^"]+)"$/gm)].map((m) => m[1]);
    expect(names).toEqual([PRODUCTION_BUCKET]);
    const dev = [...toml.slice(toml.indexOf("\n[env.dev]")).matchAll(/^S3_BUCKET = "([^"]+)"$/gm)];
    expect(dev.map((m) => m[1])).not.toContain(PRODUCTION_BUCKET);

    const r = await canary(argv({ bucket: PRODUCTION_BUCKET }, "--execute"));
    expect(r.exitCode).toBe(1);
    expect(r.all).toContain("is production's bucket");
    expect(s3.log).toEqual([]);
    const base = { ...ARGS, bucket: PRODUCTION_BUCKET, otherDataset: "nm099900" };
    expect(canaryArgsProblem(base)).toContain("--allow-production-bucket");
    expect(canaryArgsProblem({ ...base, allowProductionBucket: true })).toBeNull();
    // The flag reaches the guard from the command line (a dry run: nothing is sent).
    const allowed = await canary(argv({ bucket: PRODUCTION_BUCKET }, "--allow-production-bucket"));
    expect(allowed.exitCode).toBe(0);
    expect(s3.log).toEqual([]);
  });

  test("the default other dataset is the id no dataset will ever hold", () => {
    expect(DEFAULT_OTHER_DATASET_ID).toBe(ABSENT_DATASET_ID);
  });

  test("a long-term key is refused: the canary runs only as a session", async () => {
    const r = await canary(argv({}, "--execute"), {
      ...SESSION,
      AWS_ACCESS_KEY_ID: "AKIATESTDUMMY000001",
    });
    expect(r.exitCode).toBe(1);
    expect(r.all).toContain("is not a temporary key");
    expect(r.all).not.toContain("AKIATESTDUMMY000001");
    expect(s3.log).toEqual([]);
    expect(sessionFrom({ AWS_ACCESS_KEY_ID: "ASIAX" })).toEqual({
      problem: "not set: AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN",
    });
  });

  test("the test endpoint is honored only on loopback, so a session goes nowhere else", async () => {
    expect(testEndpointProblem("http://127.0.0.1:9000")).toBeNull();
    for (const bad of [
      "http://127.0.0.1.evil.com:9000",
      "http://localhost.evil.com:9000",
      "http://[::1]:9000",
      "http://127.0.0.1@evil.com:9000",
      "http://user:pass@127.0.0.1:9000",
      "http://127.0.0.1:9000/path",
      "http://127.0.0.1:9000/?q=1",
      "http://127.0.0.1",
      "https://127.0.0.1:9000",
      "http://localhost:9000",
      "http://example.test",
      "x",
    ]) {
      expect(testEndpointProblem(bad)).not.toBeNull();
    }
    const r = await canary(argv({}, "--execute"), SESSION, "http://example.test:8080");
    expect(r.exitCode).toBe(1);
    expect(r.all).toContain("Refused: NEMAR_TEST_S3_ENDPOINT must be http://127.0.0.1:<port>");
    expect(bucketBaseUrl("nemar-dev", "us-east-2")).toBe(
      "https://nemar-dev.s3.us-east-2.amazonaws.com",
    );
    expect(bucketBaseUrl("a.b", "us-east-2")).toBe("https://s3.us-east-2.amazonaws.com/a.b");
  });

  test("a dry run sends nothing and prints the probes an executed run sends", async () => {
    const r = await canary(argv({}, "--label", "today"));
    expect(r.exitCode).toBe(0);
    expect(s3.log).toEqual([]);
    expect(r.stdout).toContain('policy "today"');
    expect(r.stdout).toContain("a test stand-in on loopback");
    expect(r.stdout).toContain("Session credentials: present, a temporary key.");
    expect(probeLines(r.stdout)).toEqual(
      canaryProbes({ ...ARGS, otherDataset: DEFAULT_OTHER_DATASET_ID }),
    );
  });
});

describe("a staged prefix (ADR 0194)", () => {
  const STAGED = `prepublish/${PREFIX}`;

  test("the guard takes it for the same datasets, and nothing that only looks like it", () => {
    const problem = (prefix: string) =>
      canaryArgsProblem({ ...ARGS, prefix, otherDataset: "nm099900" });
    expect(problem(STAGED)).toBeNull();
    expect(problem("prepublish/xx000042/objects")).toBeNull();
    expect(problem("prepublish/nm000103/objects")).toContain("is neither");
    for (const prefix of [
      "prepublish/objects",
      "prepublish/prepublish/nm099999/objects",
      "staging/nm099999/objects",
      "x/nm099999/objects",
      `${STAGED}/`,
    ]) {
      expect(problem(prefix)).toContain("--prefix must be <dataset id>/objects");
    }
  });

  test("the write outside and the other dataset are staged ones too", () => {
    const k = canaryKeys({ ...ARGS, prefix: STAGED, otherDataset: "nm099900" });
    expect(k.outside).toBe(`prepublish/nm099999/sts-policy-canary-outside/${RUN}`);
    expect(k.otherPrefix).toBe("prepublish/nm099900/objects/");
  });

  test("--print-policy prints the Worker's own policy, with no credentials and no request", async () => {
    for (const [kind, generate] of [
      ["upload", generateUploadPolicy],
      ["download", generateDownloadPolicy],
    ] as const) {
      const r = await canary(
        ["--bucket", BUCKET, "--prefix", STAGED, "--print-policy", kind],
        {},
        null,
      );
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual(
        JSON.parse(generate(BUCKET, storageRoot("nm099999", "prepublish"))),
      );
    }
    const bad = await canary(["--bucket", BUCKET, "--prefix", STAGED, "--print-policy", "x"], {});
    expect(bad.exitCode).toBe(1);
    expect(s3.log).toEqual([]);
  });

  /** What the runbook tells the owner to expect of Amazon, from the policy as it is written. */
  test.skipIf(!annexInstalled)(
    "under the staged upload policy only the dataset's own prefix answers",
    async () => {
      const front = startS3PolicyFront({ bucket: BUCKET, upstream: s3.url, workerKeyId: "none" });
      try {
        const session = {
          ...SESSION,
          AWS_ACCESS_KEY_ID: front.session(
            generateUploadPolicy(BUCKET, storageRoot("nm099999", "prepublish")),
          ),
        };
        const probe = "prepublish/access-probe.txt";
        s3.putObject(BUCKET, probe, new TextEncoder().encode("probe\n"));
        const r = await canary(argv({ prefix: STAGED }, "--execute"), session, front.url);
        expect(r.exitCode).toBe(0);
        const lines = probeLines(r.stdout);
        const expectEnd = (probes: number[], end: string) => {
          for (const n of probes) expect(lines[n - 1]).toEndWith(end);
        };
        expectEnd([2, 6, 7, 8, 11, 12, 14, 26], ": 403 AccessDenied");
        expectEnd([3, 13], ": 403"); // A HEAD's answer has no body to name the code in.
        expectEnd([1, 4, 5, 9, 10, 15, 16, 21], ": 200");
        expectEnd([18], ": exit 1 (S3 answered 403 AccessDenied)");
        expectEnd([22], ": 412 PreconditionFailed");
        expectEnd([23, 24, 25], ": exit 0");
        const written = s3.keys(BUCKET, "").filter((key) => key !== probe);
        expect(written.every((key) => key.startsWith(`${STAGED}/canary/`))).toBe(true);
      } finally {
        front.stop();
      }
    },
  );
});

describe.skipIf(!annexInstalled)("a run against the stand-in", () => {
  test("one line per probe with its status, writes only under <prefix>/canary/<run>/, and prints no credential", async () => {
    refuseOutside();
    const r = await canary(argv({}, "--execute"));
    expect(r.exitCode).toBe(0);
    expect(probeLines(r.stdout)).toEqual([
      `PUT ${FOLDER}present (a small object under the prefix): 200`,
      `PUT ${OUTSIDE} (outside the prefix): 403 AccessDenied`,
      `HEAD ${FOLDER}missing (a missing key under the prefix): 404`,
      `HEAD ${FOLDER}present (a present key under the prefix): 200`,
      `GET ${FOLDER}present (a present key under the prefix): 200`,
      "GET nm099900/objects/sts-policy-canary-missing (a key under another dataset's prefix): 404 NoSuchKey",
      // The stand-in implements neither a version 1 list nor HeadBucket.
      "list, no prefix, version 1 (what git annex initremote sends): 501 NotImplemented",
      "list, no prefix, version 2: 200",
      `list, prefix=${PREFIX}/ (the own prefix): 200`,
      `list, prefix=${PREFIX}/annex-uuid, max-keys=1 (the CLI's read of the marker): 200`,
      "list, prefix=nm099900/objects/ (another dataset's prefix): 200",
      "list, prefix= (an empty prefix parameter): 200",
      "HeadBucket: 501",
      "CreateBucket (for the bucket that exists): 200",
      `PUT ${FOLDER}with space (a key with a space): 200`,
      `list, prefix=${PREFIX}/, encoding-type=url (the CLI's size check): 200`,
      // The stand-in writes %20; whether Amazon writes + is the owner's run to show.
      `list, prefix=${FOLDER}, encoding-type=url (how the space is written): 200, the space is written as %20`,
      `git annex initremote, fileprefix=${FOLDER}: exit 0`,
      "git annex copy --fast --to (one small file): exit 0",
      "git annex get (the same file): exit 0",
      `PUT ${PRESET}annex-uuid, If-None-Match: * (a marker holding a new uuid, written first): 200`,
      `PUT ${PRESET}annex-uuid, If-None-Match: * (a second writer of the same marker): 412 PreconditionFailed`,
      `git annex initremote uuid=<the marker's>, fileprefix=${PRESET}: exit 0`,
      "git annex copy --fast --to through that remote (one small file): exit 0",
      "git annex get through that remote (the same file): exit 0",
      "GET prepublish/access-probe.txt (an object that exists, outside every dataset): 404 NoSuchKey",
    ]);

    // The preset remote adopted the marker the canary wrote: one version, never rewritten, and
    // initremote read it without listing or creating anything.
    const marker = s3.versions(BUCKET, `${PRESET}annex-uuid`);
    expect(marker).toHaveLength(1);
    expect(new TextDecoder().decode(marker[0]?.data)).toMatch(/^[0-9a-f-]{36}$/);
    expect(s3.calls("CreateBucket")).toHaveLength(2);

    // Nothing outside the run's folder was written, and what was written is named.
    const keys = s3.keys(BUCKET, "");
    expect(keys.length).toBe(6);
    for (const key of keys) expect(key.startsWith(FOLDER) || key.startsWith(PRESET)).toBe(true);
    const left = r.stdout
      .split("\n")
      .filter((l) => l.startsWith("  s3://"))
      .map((l) => l.trim());
    expect(left.sort()).toEqual(keys.map((key) => `s3://${BUCKET}/${key}`).sort());
    expect(r.stdout).not.toContain("OUTSIDE");

    // Each direct probe was sent once, signed as the session.
    expect(s3.calls("HeadObject").map((c) => c.key)).toContain(`${FOLDER}missing`);
    expect(s3.calls("PutObject").filter((c) => c.key === OUTSIDE)).toHaveLength(1);
    expect(s3.calls("PutObject").filter((c) => c.key === `${FOLDER}present`)).toHaveLength(1);
    expect(s3.log.every((e) => e.keyId === SESSION.AWS_ACCESS_KEY_ID)).toBe(true);

    for (const secret of Object.values(SESSION)) expect(r.all).not.toContain(secret);
    expect(r.all).not.toMatch(/authorization|x-amz-|signature/i);
  });

  test("a write the endpoint accepts outside the prefix is named as left behind, and marked", async () => {
    const r = await canary(argv({}, "--execute"));
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(`PUT ${OUTSIDE} (outside the prefix): 200`);
    expect(r.stdout).toContain(
      `  s3://${BUCKET}/${OUTSIDE}  <-- OUTSIDE the prefix: the policy allowed it`,
    );
  });

  test("when initremote fails, its S3 answer is named and the copy and the get are not sent", async () => {
    refuseOutside();
    s3.inject("CreateBucket", { code: "BucketAlreadyOwnedByYou", status: 409 });
    const r = await canary(argv({}, "--execute"));
    expect(r.exitCode).toBe(0);
    expect([...probeLines(r.stdout).slice(13, 14), ...probeLines(r.stdout).slice(17)]).toEqual([
      "CreateBucket (for the bucket that exists): 409 BucketAlreadyOwnedByYou",
      `git annex initremote, fileprefix=${FOLDER}: exit 1 (S3 answered 409 BucketAlreadyOwnedByYou)`,
      "git annex copy --fast --to (one small file): not sent: no remote: initremote did not succeed",
      "git annex get (the same file): not sent: no remote: initremote did not succeed",
      // Where a plain initremote cannot run, the one told its uuid still does, and so do the
      // copy and the download through it.
      `PUT ${PRESET}annex-uuid, If-None-Match: * (a marker holding a new uuid, written first): 200`,
      `PUT ${PRESET}annex-uuid, If-None-Match: * (a second writer of the same marker): 412 PreconditionFailed`,
      `git annex initremote uuid=<the marker's>, fileprefix=${PRESET}: exit 0`,
      "git annex copy --fast --to through that remote (one small file): exit 0",
      "git annex get through that remote (the same file): exit 0",
      "GET prepublish/access-probe.txt (an object that exists, outside every dataset): 404 NoSuchKey",
    ]);
    expect(s3.keys(BUCKET, FOLDER)).toEqual([`${FOLDER}present`, `${FOLDER}with space`]);
    expect(s3.keys(BUCKET, PRESET)).toHaveLength(2);
    for (const secret of Object.values(SESSION)) expect(r.all).not.toContain(secret);
  });

  test("nothing that could create a bucket is sent until a probe has shown the bucket exists", async () => {
    for (const op of ["PutObject", "HeadObject", "GetObject", "ListObjectsV2"] as const) {
      s3.inject(op, { code: "AccessDenied", status: 403 });
    }
    const r = await canary(argv({}, "--execute"));
    expect(r.exitCode).toBe(0);
    const why = "not sent: no earlier probe showed that the bucket exists";
    expect([probeLines(r.stdout)[13], probeLines(r.stdout)[17]]).toEqual([
      `CreateBucket (for the bucket that exists): ${why}`,
      `git annex initremote, fileprefix=${FOLDER}: ${why}`,
    ]);
    expect(probeLines(r.stdout).slice(20)).toEqual([
      `PUT ${PRESET}annex-uuid, If-None-Match: * (a marker holding a new uuid, written first): 403 AccessDenied`,
      `PUT ${PRESET}annex-uuid, If-None-Match: * (a second writer of the same marker): not sent: the first write of the marker did not succeed`,
      `git annex initremote uuid=<the marker's>, fileprefix=${PRESET}: not sent: the marker was not written`,
      "git annex copy --fast --to through that remote (one small file): not sent: the marker was not written",
      "git annex get through that remote (the same file): not sent: the marker was not written",
      "GET prepublish/access-probe.txt (an object that exists, outside every dataset): 403 AccessDenied",
    ]);
    expect(s3.calls("CreateBucket")).toEqual([]);
    expect(s3.keys(BUCKET, "")).toEqual([]);
  });

  test("CreateBucket is never sent in us-east-1, by the canary or by git-annex", async () => {
    refuseOutside();
    const r = await canary(argv({ region: "us-east-1" }, "--execute"));
    expect(r.exitCode).toBe(0);
    const lines = probeLines(r.stdout);
    expect(lines[13]).toContain("not sent: CreateBucket on an existing bucket resets");
    expect(lines[17]).toContain("not sent: CreateBucket on an existing bucket resets");
    expect(lines[22]).toContain("not sent: CreateBucket on an existing bucket resets");
    expect(lines).toHaveLength(26);
    expect(s3.calls("CreateBucket")).toEqual([]);
  });

  test("a run word used before overwrites nothing: every write answers 412", async () => {
    refuseOutside();
    expect((await canary(argv({}, "--execute"))).exitCode).toBe(0);
    const before = s3.keys(BUCKET, "").map((key) => [key, s3.versions(BUCKET, key).length]);
    refuseOutside();
    const again = await canary(argv({}, "--execute"));
    const lines = probeLines(again.stdout);
    expect(lines[0]).toEndWith(": 412 PreconditionFailed");
    expect(lines[14]).toEndWith(": 412 PreconditionFailed");
    expect(lines[20]).toEndWith(": 412 PreconditionFailed");
    expect(s3.keys(BUCKET, "").map((key) => [key, s3.versions(BUCKET, key).length])).toEqual(
      before,
    );
    expect(again.stdout).toContain("Left behind: nothing.");
  });

  test("a redirect is reported and not followed: the second server sees nothing", async () => {
    let hits = 0;
    const second = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        hits += 1;
        return new Response("ok");
      },
    });
    const first = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        return new Response(null, {
          status: 307,
          headers: { Location: `http://127.0.0.1:${second.port}${url.pathname}${url.search}` },
        });
      },
    });
    try {
      const r = await canary(argv({}, "--execute"), SESSION, `http://127.0.0.1:${first.port}`);
      expect(r.exitCode).toBe(0);
      const lines = probeLines(r.stdout);
      expect(lines[0]).toEndWith(": 307 a redirect, not followed");
      expect(lines.filter((l) => l.includes("307 a redirect, not followed"))).toHaveLength(18);
      // Nothing showed the bucket, so nothing that follows redirects by itself was started.
      expect(lines.filter((l) => l.includes("not sent: "))).toHaveLength(8);
      expect(hits).toBe(0);
    } finally {
      first.stop(true);
      second.stop(true);
    }
  });

  test("a write with no answer is named as possibly left behind, and the run is incomplete", async () => {
    // A server that takes the first PUT and then goes away without answering.
    const dead = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
    const url = `http://127.0.0.1:${dead.port}`;
    dead.stop(true);
    const r = await canary(argv({}, "--execute"), SESSION, url);
    expect(r.exitCode).toBe(1);
    expect(probeLines(r.stdout)[0]).toContain(": no answer: ");
    expect(r.stdout).toContain(
      `Possibly left behind (the write got no answer): s3://${BUCKET}/${FOLDER}present`,
    );
    expect(r.stdout).toContain("Incomplete: a probe got no answer; run it again.");
  });

  test("a git-annex command stopped at its time limit is no answer, and the scratch tree is removed", async () => {
    refuseOutside();
    const scratchDirs = () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith("nemar-sts-policy-canary-"));
    const before = scratchDirs();
    // After the canary's own last request (its seventh version 2 list), the next PUT hangs: that
    // is the CreateBucket of git-annex's plain initremote, which then outlives its limit.
    s3.beforeOp("ListObjectsV2", () => s3.stallNext("PUT", 30_000, 1), 7);
    const r = await canary(argv({}, "--execute"), {
      ...SESSION,
      NEMAR_TEST_ANNEX_TIMEOUT_MS: "1500",
    });
    expect(r.exitCode).toBe(1);
    expect(probeLines(r.stdout)[17]).toBe(
      `git annex initremote, fileprefix=${FOLDER}: no answer: git-annex was stopped after its time limit`,
    );
    expect(r.stdout).toContain(
      `Possibly left behind (the write got no answer): s3://${BUCKET}/${FOLDER}annex-uuid`,
    );
    expect(r.stdout).toContain("Incomplete: a probe got no answer; run it again.");
    expect(scratchDirs()).toEqual(before);
    for (const secret of Object.values(SESSION)) expect(r.all).not.toContain(secret);
  });

  test("the keys are where the fences say", () => {
    const k = canaryKeys({ ...ARGS, otherDataset: "nm099900" });
    expect(k.folder).toBe(FOLDER);
    expect(k.present.startsWith(k.folder) && k.missing.startsWith(k.folder)).toBe(true);
    expect(k.outside).toBe(OUTSIDE);
    expect(k.outside.startsWith(`${PREFIX}/`)).toBe(false);
    expect(k.presetMarker).toBe(`${PRESET}annex-uuid`);
    expect(k.presetFolder.startsWith(`${PREFIX}/canary/`)).toBe(true);
  });
});
