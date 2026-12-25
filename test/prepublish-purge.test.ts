/**
 * `scripts/prepublish-purge.ts` (ADR 0194, #3323), run as a subprocess with the REAL `aws` command against an
 * S3 stand-in, over a dataset the Worker's own promotion published and a git-annex branch in a real bare
 * repository. What stands in for `bunx cfman wrangler` runs the script's own SQL on a copy of the real,
 * migrated database; `gh` answers a dummy token.
 *
 * CI TIER: unit-pure. It starts the script and the aws CLI against loopback only: a child is given an
 * environment made from nothing, dummy credentials, and a proxy that refuses any other host.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BUCKET,
  DAY,
  type PromotedWorld,
  sha256Key,
  startPromotedWorld,
  text,
} from "../backend/test/helpers/promoted-dataset";
import { assertPurgeable, groupsOf, hiddenKeys } from "../scripts/prepublish-purge";
import { type StagedRoot, StorageLocationError, promotionRoots } from "../shared/storage-location";
import { type RefusingProxy, startRefusingProxy } from "./helpers/refusing-proxy";
import { toolOrFail } from "./scrub/helpers/require-tools";

setDefaultTimeout(120_000);

const AWS = Bun.which("aws");
const awsInstalled = toolOrFail("aws", AWS !== null);
const SCRIPT = join(import.meta.dir, "..", "scripts", "prepublish-purge.ts");
const ID = "nm098765";
const DATA = `objects/${sha256Key(text("a recording"))}`;
const SECRET = "purge-secret-never-real";

let w: PromotedWorld;
let from: string;
let to: string;
let home: string;
let proxy: RefusingProxy;

/** Answers `bunx cfman wrangler ... d1 execute` from a file of the database, and writes down what it was asked. */
const D1_STANDIN = `
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const home = ${"`${process.env.HOME}`"};
const args = process.argv.slice(2);
appendFileSync(home + "/d1.log", JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
const nth = readFileSync(home + "/d1.log", "utf8").trim().split("\\n").length;
const file = [home + "/db-" + nth + ".sqlite", home + "/db.sqlite"].find((f) => existsSync(f));
const db = new Database(file, { readonly: true });
const results = db.query(args[args.indexOf("--command") + 1]).all();
console.log("\\u001b[33m[WARNING]\\u001b[0m a proxy is set");
console.log(JSON.stringify([{ results, success: true, meta: { duration: 1 } }], null, 2));
`;

beforeEach(async () => {
  w = startPromotedWorld();
  proxy = startRefusingProxy();
  ({ from, to } = await w.promoted(ID, {
    [DATA]: text("a recording"),
    "version/v1.0.0.json": text("{}"),
    "zarr/a store/.zattrs+x": text("{ }"),
    [`archives/${ID}_v1.0.0.zip`]: text("zip"),
  }));
  home = mkdtempSync(join(tmpdir(), "nemar-prepublish-purge-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  const shim = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  writeFileSync(join(home, "d1.ts"), D1_STANDIN);
  shim("bunx", `exec "${process.execPath}" "${join(home, "d1.ts")}" "$@"`);
  shim("gh", "echo gho_standin");
  w.s3.log.length = 0;
});

afterEach(() => {
  const { strangers } = w;
  w.stop();
  proxy.stop();
  rmSync(home, { recursive: true, force: true });
  expect(strangers).toEqual([]);
  expect(proxy.escaped).toEqual([]);
});

/** The database as it is now, for the nth time the script asks, or for every time. */
const saveDb = (nth?: number) =>
  writeFileSync(join(home, nth === undefined ? "db.sqlite" : `db-${nth}.sqlite`), w.db.serialize());

/** The whole environment of a child: dummy keys, the stand-ins, and a proxy that refuses the rest. */
const childEnv = (): Record<string, string> => ({
  PATH: `${join(home, "bin")}:${dirname(AWS ?? "/usr/bin/aws")}:/usr/bin:/bin`,
  HOME: home,
  TMPDIR: home,
  NO_COLOR: "1",
  AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
  AWS_SECRET_ACCESS_KEY: SECRET,
  AWS_SESSION_TOKEN: "dummy-session-token",
  AWS_EC2_METADATA_DISABLED: "true",
  AWS_MAX_ATTEMPTS: "1",
  NEMAR_TEST_S3_ENDPOINT: w.s3.url,
  NEMAR_TEST_GITHUB_API: w.githubUrl,
  ...proxy.env,
});

async function purge(args: string[], extra: Record<string, string> = {}) {
  if (!existsSync(join(home, "db.sqlite"))) saveDb();
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", SCRIPT, ...args],
    env: { ...childEnv(), ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(out + err).not.toContain(SECRET);
  expect(out + err).not.toContain("gho_standin");
  return { exitCode, all: `${out}\n${err}` };
}

/** Every version and marker under the staged root. */
const stored = (root = from) =>
  w.s3.keys(BUCKET, root).flatMap((key) => w.s3.versions(BUCKET, key).map((v) => v.versionId));
const deletes = () => w.s3.log.filter((e) => e.op === "DeleteObject" || e.op === "DeleteObjects");
const asked = () =>
  readFileSync(join(home, "d1.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { cwd: string; args: string[] });

async function expectRefused(args: string[], says: string, exitCode = 3): Promise<void> {
  const before = stored();
  const refused = await purge(args);
  expect(refused.exitCode, refused.all).toBe(exitCode);
  expect(refused.all).toContain(says);
  expect(deletes()).toEqual([]);
  expect(stored()).toEqual(before);
}

test("one dataset id, and nothing else, is taken", async () => {
  for (const args of [
    [],
    ["nm1"],
    [ID, ID],
    ["prepublish/"],
    [`${ID}' OR 1=1 --`],
    [ID, "--all"],
  ]) {
    expect((await purge(args)).exitCode).toBe(2);
  }
  expect((await purge(["--help"])).all).toContain("nemar-ops-cleanup");
  expect(existsSync(join(home, "d1.log"))).toBe(false);
  expect(w.s3.log).toEqual([]);
});

test("a test's seam that is not on loopback, or only one of the two, is refused", async () => {
  for (const extra of [
    { NEMAR_TEST_GITHUB_API: "" },
    { NEMAR_TEST_S3_ENDPOINT: "" },
    { NEMAR_TEST_S3_ENDPOINT: "https://s3.us-east-2.amazonaws.com" },
  ]) {
    expect((await purge([ID, "--execute"], extra as Record<string, string>)).exitCode).toBe(2);
  }
  expect(w.s3.log).toEqual([]);
});

describe("what the script may delete, and in which groups", () => {
  const { source, destination } = promotionRoots(ID);
  const odd = `${source}archives/../../../nm098700/x`;

  test("a name with a dot segment only when it begins with this root as written, and is hidden", () => {
    expect(() => assertPurgeable(source, `${source}zarr/x`, new Set())).not.toThrow();
    expect(() => assertPurgeable(source, odd, new Set([odd]))).not.toThrow();
    expect(() => assertPurgeable(source, odd, new Set())).toThrow(StorageLocationError);
    expect(() => assertPurgeable(source, odd, new Set([`${source}zarr/x`]))).toThrow();
    for (const other of [
      `prepublish/nm098766/../${ID}/x`,
      `${destination}zarr/../x`,
      `x/../${source}y`,
      `prepublish/${ID}`,
      `${destination}zarr/x`,
    ]) {
      expect(() => assertPurgeable(source, other, new Set([other])), other).toThrow();
    }
    const cast = destination as unknown as StagedRoot;
    const theirs = `${destination}zarr/../x`;
    expect(() => assertPurgeable(cast, theirs, new Set([theirs]))).toThrow();
  });

  test("a name is hidden when its latest version is a delete marker, and not when an older one is", () => {
    const version = (key: string, kind: "version" | "marker", isLatest: boolean) => ({
      key,
      kind,
      isLatest,
    });
    expect([
      ...hiddenKeys([
        version("hidden", "marker", true),
        version("hidden", "version", false),
        version("written again", "version", true),
        version("written again", "marker", false),
        version("never hidden", "version", true),
      ]),
    ]).toEqual(["hidden"]);
  });

  test("a group is one stretch of names in S3's order, whatever order the listing came in", () => {
    // Two pages of a listing, each with its versions first and its markers after them.
    const name = (i: number) => `${source}zarr/${String(i).padStart(3, "0")}`;
    const page = (first: number) => [
      ...Array.from({ length: 60 }, (_, i) => ({ key: name(first + i * 2), versionId: "v" })),
      ...Array.from({ length: 60 }, (_, i) => ({ key: name(first + i * 2 + 1), versionId: "m" })),
    ];
    const listed = [
      ...page(0),
      ...page(120),
      { key: `${source}zarr/\u{1f600}`, versionId: "v" },
      { key: `${source}zarr/\uff5e`, versionId: "m" },
    ];
    const current = listed
      .filter((v) => v.versionId === "v")
      .map(({ key }) => ({ key, size: 1, etag: '"x"', lastModified: 0 }));
    const groups = groupsOf(listed, current);
    const inOrder = groups.flatMap((group) => group.refs.map((ref) => ref.key));
    const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    expect(inOrder).toEqual(listed.map((v) => v.key).sort(bytes));
    expect(inOrder.at(-1)).toBe(`${source}zarr/\u{1f600}`);
    expect(groups.map((group) => group.files.length)).toEqual([50, 50, 21]);
    expect(groups.map((group) => group.after)).toEqual([null, name(98), name(198)]);
  });
});

describe.skipIf(!awsInstalled)("with the aws command", () => {
  /** One day after the promotion: too early for the daily job. */
  const early = () =>
    w.db.run("UPDATE dataset_promotions SET finished_at = datetime('now', '-1 days')");

  test("a dry run says what is there and deletes nothing; --execute leaves no version and no marker", async () => {
    early();
    // History under the prefix: an older version, and a file hidden by a marker.
    w.s3.putObject(BUCKET, `${from}version/v1.0.0.json`, text("{}"));
    w.s3.putObject(BUCKET, `${from}qa/hidden.html`, text("old"));
    w.s3.putDeleteMarker(BUCKET, `${from}qa/hidden.html`);
    w.s3.putObject(BUCKET, "prepublish/nm098766/objects/x", text("theirs"));
    w.date(`${from}version/v1.0.0.json`, Date.now() - 20 * DAY);
    const published = stored(to);
    const before = stored();

    const dry = await purge([ID]);
    expect(dry.exitCode, dry.all).toBe(0);
    expect(dry.all).toContain("Dry run: nothing was deleted.");
    expect(dry.all).toContain("7 version(s)");
    expect(dry.all).toContain("1 delete marker(s)");
    expect(deletes()).toEqual([]);
    expect(stored()).toEqual(before);

    const done = await purge([ID, "--execute"]);
    expect(done.exitCode, done.all).toBe(0);
    expect(done.all).toContain(
      `Done: nothing is left under ${from}, no version and no delete marker.`,
    );
    expect(stored()).toEqual([]);
    // By version id, with no lock bypassed, and nothing outside the staged copy.
    const [only, ...more] = deletes();
    expect(more).toEqual([]);
    expect(only).toMatchObject({ op: "DeleteObjects", bypass: false });
    expect(only?.items?.map((i) => i.versionId).sort()).toEqual([...before].sort());
    expect(stored(to)).toEqual(published);
    expect(stored("prepublish/nm098766/")).toHaveLength(1);

    // Again: there is nothing to do, and it says so.
    const again = await purge([ID, "--execute"]);
    expect(again.all).toContain(`Nothing is left under ${from}`);
    expect(deletes()).toHaveLength(1);
  });

  test("the bucket and the database are chosen together", async () => {
    await purge([ID]);
    const [production] = asked();
    expect(production?.cwd).toEndWith("/backend");
    expect(production?.args.slice(0, 9).join(" ")).toBe(
      "cfman wrangler --account sccn d1 execute nemar-db --remote --json",
    );
    expect(new Set(w.s3.log.map((e) => e.bucket))).toEqual(new Set(["nemar"]));
    w.s3.log.length = 0;
    await purge([ID, "--dev"]);
    expect(asked().at(-1)?.args.slice(4, 10).join(" ")).toBe(
      "d1 execute nemar-db-dev --env dev --remote",
    );
    expect(new Set(w.s3.log.map((e) => e.bucket))).toEqual(new Set(["nemar-dev"]));
  });

  test.each([
    ["prepublish", "UPDATE datasets SET storage_location = 'prepublish'", 'stored at "prepublish"'],
    ["promoting", "UPDATE datasets SET storage_location = 'promoting'", 'stored at "promoting"'],
    ["unfinished", "UPDATE dataset_promotions SET finished_at = NULL", "not recorded as finished"],
    [
      "not looked at for late files",
      "UPDATE dataset_promotions SET late_checked_at = NULL",
      "arrived late",
    ],
    [
      "with kept files",
      "UPDATE dataset_promotions SET late_kept = '{}'",
      "administrator's decision",
    ],
    ["without a record", "DELETE FROM dataset_promotions", "no record of a promotion"],
  ])("a dataset that is %s is refused", async (_name, sql, says) => {
    w.db.run(sql);
    await expectRefused([ID, "--execute"], says);
    expect(w.s3.log).toEqual([]);
  });

  test("conditions that changed while the files were checked: refused before the first delete", async () => {
    saveDb(1);
    w.db.run("UPDATE datasets SET storage_location = 'promoting'");
    saveDb();
    await expectRefused([ID, "--execute"], 'stored at "promoting"');
    expect(asked()).toHaveLength(2);
  });

  test.each([
    ["missing", () => w.s3.putDeleteMarker(BUCKET, `${to}${DATA}`)],
    [
      "unlocked",
      () =>
        w.s3.clearLock(
          BUCKET,
          `${to}${DATA}`,
          w.s3.current(BUCKET, `${to}${DATA}`)?.versionId as string,
        ),
    ],
  ])(
    "one file whose public one is %s: named, and nothing at all is deleted",
    async (why, spoil) => {
      spoil();
      await expectRefused([ID, "--execute"], `${why}: ${from}${DATA}`);
    },
  );

  test("a file that arrives after the versions were listed stays, and it is not called done", async () => {
    w.s3.beforeOp(
      "HeadObject",
      () => w.s3.putObject(BUCKET, `${from}archives/v9.9.9.zip`, text("late")),
      w.s3.opCount("HeadObject") + 1,
    );
    const run = await purge([ID, "--execute"]);
    expect(run.exitCode, run.all).toBe(5);
    expect(run.all).toContain("NOT DONE");
    expect(run.all).not.toContain("Done:");
    expect(w.read(`${from}archives/v9.9.9.zip`)).toBe("late");
    expect(stored()).toHaveLength(1);
  });

  test("a public file that goes after the first deletes: it stops there, and says so", async () => {
    // Ordinary uploads: one ETag at both places, so that nothing but the listing says it is there.
    const names = Array.from({ length: 80 }, (_, i) => `zarr/chunk-${String(i).padStart(2, "0")}`);
    for (const [i, name] of names.entries()) {
      for (const root of [from, to]) w.s3.putObject(BUCKET, `${root}${name}`, text(`${i}`));
      w.date(`${from}${name}`, Date.now() - 20 * DAY);
      w.date(`${to}${name}`, Date.now() - 16 * DAY);
    }
    const last = names.at(-1) as string;
    w.s3.beforeOp(
      "DeleteObjects",
      () => w.s3.putDeleteMarker(BUCKET, `${to}${last}`),
      w.s3.opCount("DeleteObjects") + 1,
    );
    const run = await purge([ID, "--execute"]);
    expect(run.exitCode, run.all).toBe(5);
    expect(run.all).toContain(`missing: ${from}${last}`);
    expect(run.all).toContain("STOPPED PARTWAY");
    expect(run.all).toContain("50 version(s) and marker(s) were deleted");
    expect(run.all).not.toContain("nothing was deleted");
    expect(run.all).not.toContain("Done:");
    expect(deletes()).toHaveLength(1);
    expect(w.read(`${from}${last}`)).toBe("79");
    // Back again, and the next run goes through.
    w.s3.putObject(BUCKET, `${to}${last}`, text("79"));
    expect((await purge([ID, "--execute"])).exitCode).toBe(0);
    expect(stored()).toEqual([]);
  });

  /** Another dataset's file, and a name under this one's root that a URL parser takes for it. */
  const THEIRS = `nm098700/${DATA}`;
  const ODD = () => `${from}archives/../../../${THEIRS}`;
  const expectTheirsUntouched = () => {
    expect(w.s3.versions(BUCKET, THEIRS)).toHaveLength(1);
    expect(w.read(THEIRS)).toBe("a recording");
    expect(w.s3.log.filter((e) => e.key.startsWith("nm098700"))).toEqual([]);
  };

  test.each([
    ["a name NEMAR stores nothing under", "unexpected", ODD],
    [
      "a data file's name that no request can carry",
      "unaddressable",
      () => `${from}objects/VURL--http://example.org/x/../y/b.edf`,
    ],
  ])("%s, not hidden: refused, and nothing is touched", async (_n, because, key) => {
    w.s3.putObject(BUCKET, THEIRS, text("a recording"));
    w.s3.putObject(BUCKET, key(), text("a recording"));
    await expectRefused([ID, "--execute"], `${because}: ${key()}`);
    expectTheirsUntouched();
  });

  test("the way out: hidden by section 9 of the runbook, its versions go with the rest", async () => {
    w.s3.putObject(BUCKET, THEIRS, text("a recording"));
    // Two versions of it, and a name like it under another staged root.
    w.s3.putObject(BUCKET, ODD(), text("older"));
    w.s3.putObject(BUCKET, ODD(), text("a recording"));
    const neighbor = `prepublish/nm098766/archives/../../../${THEIRS}`;
    w.s3.putObject(BUCKET, neighbor, text("a recording"));
    await expectRefused([ID, "--execute"], `unexpected: ${ODD()}`);

    // Section 9's own command, with the real aws: the name goes in the body.
    const names = join(home, "one-name.json");
    writeFileSync(names, JSON.stringify({ Objects: [{ Key: ODD() }] }));
    // Not spawnSync: the stand-in answers from this process.
    const hide = Bun.spawn(
      ["aws", "s3api", "delete-objects", "--bucket", BUCKET, "--delete", `file://${names}`],
      {
        env: { ...childEnv(), AWS_ENDPOINT_URL_S3: w.s3.url, AWS_DEFAULT_REGION: "us-east-2" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [said, problem] = await Promise.all([
      new Response(hide.stdout).text(),
      new Response(hide.stderr).text(),
    ]);
    expect(await hide.exited, problem).toBe(0);
    expect(JSON.parse(said).Deleted).toMatchObject([{ Key: ODD() }]);
    expect(w.s3.current(BUCKET, ODD())).toBeUndefined();
    expect(w.s3.versions(BUCKET, ODD())).toHaveLength(3);
    w.s3.log.length = 0;

    const dry = await purge([ID]);
    expect(dry.exitCode, dry.all).toBe(0);
    expect(deletes()).toEqual([]);
    const done = await purge([ID, "--execute"]);
    expect(done.exitCode, done.all).toBe(0);
    expect(done.all).toContain(`Done: nothing is left under ${from}`);
    expect(stored()).toEqual([]);
    expect(w.s3.versions(BUCKET, ODD())).toEqual([]);
    // By version id, each under this root as it is written.
    const items = deletes().flatMap((e) => e.items ?? []);
    expect(items.filter((i) => !i.versionId || !i.key.startsWith(from))).toEqual([]);
    expect(items.filter((i) => i.key === ODD())).toHaveLength(3);
    expect(w.read(neighbor)).toBe("a recording");
    expectTheirsUntouched();
  });

  test("names S3 sorts by their bytes: each group is checked against its own stretch of the public side", async () => {
    // JavaScript puts the second before the first; S3, by UTF-8, the other way round.
    const names = ["\uff5e", "\u{1f600}"].flatMap((first) =>
      Array.from({ length: 40 }, (_, i) => `zarr/${first}-${String(i).padStart(2, "0")}`),
    );
    for (const [i, name] of names.entries()) {
      for (const root of [from, to]) w.s3.putObject(BUCKET, `${root}${name}`, text(`${i}`));
      w.date(`${from}${name}`, Date.now() - 20 * DAY);
      w.date(`${to}${name}`, Date.now() - 16 * DAY);
    }
    const run = await purge([ID, "--execute"]);
    expect(run.exitCode, run.all).toBe(0);
    expect(stored()).toEqual([]);
    expect(deletes()).toHaveLength(2);
  });

  test("a version S3 refuses to delete: it is said, and it is not called done", async () => {
    const key = `${from}${DATA}`;
    w.s3.inject("DeleteObjectsItem", { code: "AccessDenied", status: 403, key });
    const run = await purge([ID, "--execute"]);
    expect(run.exitCode, run.all).toBe(5);
    expect(run.all).toContain("access-denied");
    expect(run.all).toContain("NOT DONE");
    expect(w.read(key)).toBe("a recording");
  });

  test("a listing that fails is not an empty one", async () => {
    for (const op of ["ListObjectVersions", "ListObjectsV2"] as const) {
      w.s3.clearFaults();
      w.s3.inject(op, { code: "AccessDenied", status: 403 });
      await expectRefused([ID, "--execute"], "Stopped:", 1);
    }
    // The last one, which would show that it is done.
    w.s3.clearFaults();
    w.s3.inject("ListObjectVersions", { code: "AccessDenied", status: 403, after: 1 });
    const run = await purge([ID, "--execute"]);
    expect(run.exitCode, run.all).toBe(1);
    expect(run.all).not.toContain("Done:");
  });

  test("a version that was current when listed and is gone when checked: refused", async () => {
    w.s3.beforeOp(
      "ListObjectsV2",
      () => w.s3.putDeleteMarker(BUCKET, `${from}${DATA}`),
      // After the versions are listed: the first is the look for data files.
      w.s3.opCount("ListObjectsV2") + 2,
    );
    await purge([ID, "--execute"]).then((run) => {
      expect(run.exitCode, run.all).toBe(3);
      expect(run.all).toContain(`not checked: ${from}${DATA}`);
    });
    expect(deletes()).toEqual([]);
  });

  test("the old place written back to the branch: recorded again, and the run after goes through", async () => {
    w.pushRemoteLine(ID, w.stagedLine(ID, Math.floor(Date.now() / 1000) + 5));
    const log = w.recordedLog(ID);
    await expectRefused([ID], "names the staged place again");
    expect(w.recordedLog(ID)).toBe(log);
    await expectRefused([ID, "--execute"], "The public one is recorded there now");
    expect(w.recordedLog(ID).trim().split("\n").at(-1)).toContain(`fileprefix=${to}objects/`);
    expect((await purge([ID, "--execute"])).exitCode).toBe(0);
    expect(stored()).toEqual([]);
  });
});
