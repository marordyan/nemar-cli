/**
 * `nemar admin storage migrate` as its people meet it (ADR 0194, #3323): the real CLI moves a private dataset
 * against the real Worker, and every kind of clone gets its files and pushes new ones with real git-annex, before,
 * during and after, and once the move is taken back. What of the harness is real is said in
 * `helpers/local-nemar.ts`; every way a move stops is `backend/test/dataset-migration.test.ts`.
 *
 * git-annex goes by the latest date of a record, so the records a test compares are dated and not left to the
 * clock. Two hours are not waited for: the record of the move is set back.
 *
 * CI TIER: process. No request leaves the machine.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDatasetPrivate } from "../backend/src/services/bucket-policy";
import { remoteLogFields, uuidsNamedInRemoteLog } from "../shared/annex-remote-log.js";
import { writeFile } from "./helpers/annex-repo";
import { gitAnnexGate } from "./helpers/git-annex-gate";
import { BUCKET, type LocalNemar, type Ran, startLocalNemar } from "./helpers/local-nemar";

setDefaultTimeout(300_000);

const HAVE_GIT_ANNEX = gitAnnexGate("test/storage-migrate-cli.test.ts");
const REPO_ROOT = join(import.meta.dir, "..");
const ID = "nm098763";
const EDF = "sub-01/eeg/sub-01_task-rest_eeg.edf";
const CONTENT = readFileSync(join(REPO_ROOT, "test/fixtures/bids-minimal", EDF));
const OLD = `${ID}/objects/`;
const NEW = `prepublish/${ID}/objects/`;

let local: LocalNemar;
let nemar: LocalNemar["nemar"];
let git: LocalNemar["git"];
let annexKey: string;

const bare = () => join(local.origins, `${ID}.git`);
const place = (name: string) => join(local.scratch.root, name);
const row = () =>
  local.db.query("SELECT storage_location AS l, visibility AS v FROM datasets").get() as {
    l: string;
    v: string;
  };
const live = (prefix: string) =>
  local.keys().filter((key) => key.startsWith(prefix) && local.s3.current(BUCKET, key));
const hasEntry = () =>
  isDatasetPrivate(JSON.parse(local.front.bucketPolicy() as string), BUCKET, ID);

async function ok(ran: Promise<Ran>): Promise<string> {
  const { exitCode, output } = await ran;
  expect(exitCode, output).toBe(0);
  return output;
}
const migrate = (...args: string[]) =>
  nemar(local.scratch.root, ["admin", "storage", "migrate", ...args]);
const execute = (...args: string[]) => ok(migrate(ID, "--apply", "--confirm", ID, ...args));
/** Eight hours pass for the move. */
function later(): void {
  const back = (column: string) => `${column} = datetime(${column}, '-8 hours')`;
  local.db.run(
    `UPDATE dataset_migrations SET ${back("started_at")}, ${back("migrated_at")}, ${back("returning_at")}`,
  );
}

async function record(repo: string, ref = "git-annex") {
  const log = await git(repo, "show", `${ref}:remote.log`);
  const uuids = uuidsNamedInRemoteLog(log, "nemar-s3");
  expect(uuids).toHaveLength(1);
  const fields = remoteLogFields(log, uuids[0] as string);
  return {
    prefix: fields?.get("fileprefix"),
    at: Number.parseFloat(fields?.get("timestamp") ?? ""),
  };
}

/** A copy of a clone made before the move, so that each test starts from the same one. */
function cloneFromBefore(kind: "cloned" | "used", name: string): string {
  cpSync(place(kind), place(name), { recursive: true, verbatimSymlinks: true });
  return place(name);
}

/** The clone gets the file from `prefix` and nowhere else, and what it recorded does not undo the move. */
async function expectData(repo: string, prefix: string): Promise<void> {
  local.front.log.length = 0;
  await ok(nemar(repo, ["dataset", "get"]));
  expect(readFileSync(join(repo, EDF))).toEqual(CONTENT);
  const reads = local.front.log.filter((r) => r.key.endsWith(annexKey) && r.method === "GET");
  expect(reads.map((r) => r.key)).toEqual([`${prefix}${annexKey}`]);
  expect((await record(repo)).prefix).toBe(prefix);
  // As a push by hand: with what others recorded meanwhile merged first.
  await git(repo, "fetch", "-q", "origin", "git-annex");
  await git(repo, "annex", "merge");
  await git(repo, "push", "-q", "origin", "git-annex");
  expect((await record(bare())).prefix).toBe(prefix);
}

async function addFile(repo: string, sub: string): Promise<string> {
  const file = `${sub}/eeg/${sub}_task-rest_eeg.edf`;
  writeFile(repo, file, `${sub} recording `.repeat(500));
  await git(repo, "annex", "add", sub);
  await git(repo, "commit", "-qm", `Add ${sub}`);
  return git(repo, "annex", "lookupkey", file);
}

beforeAll(async () => {
  if (!HAVE_GIT_ANNEX) return;
  // A deposit from before the switch, at the public root with its own policy entry.
  local = await startLocalNemar("nemar-storage-migrate-cli", {
    PREPUBLISH_DEPOSITS_ENABLED: undefined,
    PROMOTION_TEST_LIMITS: JSON.stringify({ requests: 8, inFlight: 1 }),
  });
  ({ nemar, git } = local);
  const { db } = local;
  db.run("UPDATE users SET role = 'admin', given_name = 'Pre', family_name = 'Pub'");
  await git(local.scratch.root, "init", "-q", "--bare", "-b", "main", bare());
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, storage_location, is_sandbox)
     VALUES (?, 'Private', ?, ?, 'private', 'public', 1)`,
  ).run(ID, local.userId, `nemarDatasets/${ID}`);
  const deposit = place("deposit");
  cpSync(join(REPO_ROOT, "test/fixtures/bids-minimal"), deposit, { recursive: true });
  await ok(
    nemar(local.scratch.root, [
      "dataset",
      "upload",
      deposit,
      "--yes",
      "--skip-validation",
      "--skip-orcid",
      "--name",
      "Private",
      "--deposit-type",
      "owner",
      "--key-status",
      "destroyed",
      "--confirm-deidentified",
    ]),
  );
  await git(deposit, "push", "-q", "origin", "git-annex");
  annexKey = await git(deposit, "annex", "lookupkey", EDF);
  expect(live(OLD)).toContain(`${OLD}${annexKey}`);
  db.run("UPDATE datasets SET is_sandbox = 0");

  // Two clones from before: one that never got a file, and one whose git-annex has verified the old place.
  for (const kind of ["cloned", "used"]) {
    await ok(nemar(local.scratch.root, ["dataset", "clone", ID, "--output", place(kind)]));
  }
  await ok(nemar(place("used"), ["dataset", "get"]));
  await git(place("used"), "annex", "drop", "--force", EDF);
  for (const kind of ["cloned", "used"]) expect((await record(place(kind))).prefix).toBe(OLD);
}, 300_000);

afterAll(async () => {
  await local?.stop();
  expect(local?.escaped ?? []).toEqual([]);
});

describe.skipIf(!HAVE_GIT_ANNEX)("a private dataset moves", () => {
  test("a look says what would be done, and nothing is done without the id twice", async () => {
    const list = await ok(migrate("--list"));
    expect(list).toContain(`${ID}  `);
    expect(list).toContain("own entry; no open request");
    expect(list).toContain("1 could be moved");
    const look = await ok(migrate(ID));
    expect(look).toContain("It can be moved");
    expect(look).toContain("--publication-intended");
    expect(look).toContain("Nothing was changed.");
    for (const args of [
      [ID, "--apply"],
      [ID, "--apply", "--confirm", "nm098764"],
      ["--apply", "--confirm", ID],
      [ID, "--list"],
      [ID, "--rollback", "--drop-entries"],
      [ID, "--apply", "--confirm", ID],
    ]) {
      const refused = await migrate(...args);
      expect(refused.exitCode, args.join(" ")).toBe(1);
    }
    expect(row()).toEqual({ l: "public", v: "private" });
    expect(live("prepublish/").filter((key) => key.includes(ID))).toEqual([]);
  });

  test("closed for uploads: a push of data is refused in words, and a get goes on", async () => {
    const begun = await execute("--publication-intended", "said so in a mail of 2026-12-01");
    expect(begun).toContain("Come back after");
    expect(row().l).toBe("migrating");
    expect(hasEntry()).toBe(true);
    await expectData(cloneFromBefore("cloned", "meanwhile"), OLD);
    const repo = cloneFromBefore("used", "pusher-meanwhile");
    await addFile(repo, "sub-02");
    const before = local.keys();
    const pushed = await nemar(repo, ["dataset", "push"]);
    expect(pushed.exitCode, pushed.output).toBe(1);
    expect(pushed.output).toContain("is being moved to the storage for unpublished data");
    expect(local.keys()).toEqual(before);
  });

  test("copied: every clone takes the new place, in several calls it follows by itself", async () => {
    later();
    const moved = await execute();
    expect(moved).toContain("stored under prepublish/ now");
    expect(moved).not.toContain("SHA256E");
    expect(row().l).toBe("prepublish");
    expect((await record(bare())).prefix).toBe(NEW);
    for (const key of [`${NEW}${annexKey}`, `${OLD}${annexKey}`]) {
      expect(local.s3.current(BUCKET, key)?.data.length).toBe(CONTENT.length);
      expect((await local.stranger(key)).status, key).toBe(403);
    }

    await ok(
      nemar(local.scratch.root, ["dataset", "clone", ID, "--output", place("fresh-between")]),
    );
    await expectData(place("fresh-between"), NEW);
    await expectData(cloneFromBefore("cloned", "cloned-between"), NEW);
    await expectData(cloneFromBefore("used", "used-between"), NEW);
  });

  test("the old files go, then the entry, and a stranger reads nothing at any point", async () => {
    later();
    expect(await execute()).toContain("Done.");
    expect(live(`${ID}/`)).toEqual([]);
    expect(hasEntry()).toBe(false);
    expect(live(NEW)).toContain(`${NEW}${annexKey}`);
    expect((await local.stranger(`${NEW}${annexKey}`)).status).toBe(403);
    // The version that is left at the old place is nobody's to read either.
    const old = local.s3.versions(BUCKET, `${OLD}${annexKey}`)[0]?.versionId;
    expect([403, 404]).toContain((await local.stranger(`${OLD}${annexKey}`)).status);
    expect(old).toBeTruthy();
    expect(await ok(migrate("--remaining"))).toContain("0 private dataset(s)");
  });

  test.each(["cloned", "used"] as const)("a clone from before, only %s", async (kind) => {
    await expectData(cloneFromBefore(kind, `${kind}-after`), NEW);
  });

  test("a fresh clone, and a download", async () => {
    await ok(nemar(local.scratch.root, ["dataset", "clone", ID, "--output", place("fresh")]));
    await expectData(place("fresh"), NEW);
    local.front.log.length = 0;
    const repo = place("download");
    await ok(nemar(local.scratch.root, ["dataset", "download", ID, "--output", repo]));
    expect(readFileSync(join(repo, EDF))).toEqual(CONTENT);
  });

  // `git annex enableremote` writes the old configuration again under a new date, and git-annex goes by the
  // latest, so the date is given here. An earlier one than the move's is outdated by the merge alone.
  test.each([
    ["later than the move", 3600],
    ["with the very date of the move", 0],
  ])("a clone from before that was enabled again by hand, dated %s", async (_when, seconds) => {
    const repo = cloneFromBefore("used", `enabled-again-${seconds}`);
    const moved = (await record(bare())).at;
    const again = await local.spawned(["git", "annex", "enableremote", "nemar-s3"], repo, {
      GIT_ANNEX_VECTOR_CLOCK: String(moved + seconds),
    });
    expect(again.exitCode, again.output).toBe(0);
    expect(await record(repo)).toEqual({ prefix: OLD, at: moved + seconds });
    await git(repo, "fetch", "-q", "origin", "git-annex");
    await git(repo, "annex", "merge");
    if (seconds > 0) expect((await record(repo)).prefix).toBe(OLD);
    await expectData(repo, NEW);
  });

  test("signed out, an old clone gets nothing and records nothing", async () => {
    const repo = cloneFromBefore("used", "signed-out");
    const was = await git(repo, "show", "git-annex:remote.log");
    const got = await nemar(repo, ["dataset", "get"], { NEMAR_CONFIG_DIR: local.signedOut() });
    expect(got.exitCode, got.output).not.toBe(0);
    expect(await git(repo, "show", "git-annex:remote.log")).toBe(was);
  });

  test.each(["used", "cloned"] as const)(
    "a clone from before, %s, pushes to the new place",
    async (kind) => {
      const repo = cloneFromBefore(kind, `pusher-${kind}`);
      if (kind === "used") await git(repo, "pull", "-q", "--rebase", "origin", "main");
      const key = await addFile(repo, kind === "used" ? "sub-03" : "sub-04");
      const pushed = await nemar(repo, ["dataset", "push", "--pr"]);
      expect(live(NEW), pushed.output).toContain(`${NEW}${key}`);
      expect(live(`${ID}/`)).toEqual([]);
      expect((await record(repo)).prefix).toBe(NEW);
    },
  );

  test("taken back: the same clones, those from the move included, read the public root again", async () => {
    expect(await execute("--rollback")).toContain("Come back after");
    expect(row().l).toBe("returning");
    expect(hasEntry()).toBe(true);
    later();
    expect(await execute("--rollback")).toContain("Taken back");
    expect(row()).toEqual({ l: "public", v: "private" });
    expect((await record(bare())).prefix).toBe(OLD);
    expect((await local.stranger(`${OLD}${annexKey}`)).status).toBe(403);
    expect(live(NEW).map((key) => key.slice(NEW.length))).toEqual(
      live(OLD).map((key) => key.slice(OLD.length)),
    );
    const repo = place("fresh");
    await git(repo, "annex", "drop", "--force", EDF);
    await expectData(repo, OLD);
    await expectData(cloneFromBefore("used", "used-back"), OLD);
  });
});
