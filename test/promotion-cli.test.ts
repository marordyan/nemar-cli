/**
 * The publication of a staged dataset as its people meet it (ADR 0194, #3322): the real CLI approves it
 * against the real Worker, and then every kind of clone gets its files with real git-annex, from public
 * storage, signed in or not. What of the harness is real is said in `helpers/local-nemar.ts`; the promotion
 * itself, and every way it stops, is `backend/test/promotion.test.ts`.
 *
 * The approval goes past the promotion and stops where GitHub's rulesets are asked, which are not stood in.
 *
 * CI TIER: process. No request leaves the machine.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { remoteLogFields, uuidsNamedInRemoteLog } from "../shared/annex-remote-log.js";
import { writeFile } from "./helpers/annex-repo";
import { gitAnnexGate } from "./helpers/git-annex-gate";
import { BUCKET, type LocalNemar, type Ran, startLocalNemar } from "./helpers/local-nemar";

setDefaultTimeout(300_000);

const HAVE_GIT_ANNEX = gitAnnexGate("test/promotion-cli.test.ts");
const REPO_ROOT = join(import.meta.dir, "..");
const ID = "nm098764";
const EDF = "sub-01/eeg/sub-01_task-rest_eeg.edf";
const CONTENT = readFileSync(join(REPO_ROOT, "test/fixtures/bids-minimal", EDF));
const OLD = `prepublish/${ID}/objects/`;
const NEW = `${ID}/objects/`;

let local: LocalNemar;
let nemar: LocalNemar["nemar"];
let git: LocalNemar["git"];
let annexKey: string;
let approval: Ran;

/** Where a git-annex branch says the data is. */
async function recorded(repo: string, ref = "git-annex"): Promise<string | undefined> {
  const log = await git(repo, "show", `${ref}:remote.log`);
  const uuids = uuidsNamedInRemoteLog(log, "nemar-s3");
  expect(uuids).toHaveLength(1);
  return remoteLogFields(log, uuids[0] as string)?.get("fileprefix");
}
/** The date of the line a git-annex branch goes by for the remote, in seconds. */
async function dated(repo: string, ref: string): Promise<number> {
  const log = await git(repo, "show", `${ref}:remote.log`);
  const uuid = uuidsNamedInRemoteLog(log, "nemar-s3")[0] as string;
  return Number.parseFloat(remoteLogFields(log, uuid)?.get("timestamp") ?? "");
}
const bare = () => join(local.origins, `${ID}.git`);
const place = (name: string) => join(local.scratch.root, name);

async function ok(ran: Promise<Ran>): Promise<string> {
  const { exitCode, output } = await ran;
  expect(exitCode, output).toBe(0);
  return output;
}

/** A clone made while the dataset was staged, copied so that each test starts from the same one. */
async function cloneFromBefore(kind: "cloned" | "used", name: string): Promise<string> {
  cpSync(place(kind), place(name), { recursive: true, verbatimSymlinks: true });
  return place(name);
}

/** What every clone has to end with: the file, read from public storage by nobody in particular. */
async function expectPublicData(repo: string): Promise<void> {
  expect(readFileSync(join(repo, EDF))).toEqual(CONTENT);
  const reads = local.front.log.filter((r) => r.key.endsWith(annexKey) && r.method === "GET");
  expect(reads.map((r) => ({ who: r.who, key: r.key, status: r.status }))).toEqual([
    { who: "anonymous", key: `${NEW}${annexKey}`, status: 200 },
  ]);
  expect(await recorded(repo)).toBe(NEW);
  // And nothing it recorded undoes the move for others: origin's branch and its own, joined, say the same.
  await git(repo, "push", "-q", "origin", "git-annex");
  expect(await recorded(bare())).toBe(NEW);
}

/** A publication request whose identifier screen is clear for what is on `main` now. */
async function requestPublication(): Promise<void> {
  local.db.run("DELETE FROM publication_requests");
  local.db
    .query(
      "INSERT INTO publication_requests (dataset_id, status, requested_by, requested_at, steps_completed, identifier_screen_status) VALUES (?, 'approving', ?, datetime('now'), '[]', 'exempt')",
    )
    .run(ID, local.userId);
  const { markDatasetScreensClean } = await import("../backend/test/helpers/identifier-screen");
  markDatasetScreensClean(local.db, ID, await git(bare(), "rev-parse", "main"));
}

beforeAll(async () => {
  if (!HAVE_GIT_ANNEX) return;
  local = await startLocalNemar("nemar-promotion-cli", {
    // Several calls for a small dataset, so the CLI has a continuation to send back.
    PROMOTION_TEST_LIMITS: JSON.stringify({ requests: 1, inFlight: 1 }),
  });
  ({ nemar, git } = local);
  const { db } = local;

  // The CLI's own upload fills it. It resumes a row that is there, which is how the dataset gets an id
  // that is not a sandbox's outside production.
  db.run("UPDATE users SET role = 'admin', given_name = 'Pre', family_name = 'Pub'");
  await git(local.scratch.root, "init", "-q", "--bare", "-b", "main", bare());
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, storage_location, is_sandbox)
     VALUES (?, 'Promoted', ?, ?, 'private', 'prepublish', 1)`,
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
      "Promoted",
      "--deposit-type",
      "owner",
      "--key-status",
      "destroyed",
      "--confirm-deidentified",
    ]),
  );
  // What the server names as the public address is the real bucket's; here it is the front's.
  await git(
    deposit,
    "annex",
    "enableremote",
    "nemar-s3",
    `publicurl=${local.front.bucketUrl}`,
    `fileprefix=${OLD}`,
  );
  await git(deposit, "push", "-q", "origin", "git-annex");
  annexKey = await git(deposit, "annex", "lookupkey", EDF);
  expect(local.keys()).toContain(`${OLD}${annexKey}`);
  db.run("UPDATE datasets SET is_sandbox = 0");

  // Two clones from before: one that never got a file, and one whose git-annex has used the old place.
  await ok(nemar(local.scratch.root, ["dataset", "clone", ID, "--output", place("cloned")]));
  await ok(nemar(local.scratch.root, ["dataset", "clone", ID, "--output", place("used")]));
  await ok(nemar(place("used"), ["dataset", "get"]));
  await git(place("used"), "annex", "drop", "--force", EDF);
  for (const kind of ["cloned", "used"]) expect(await recorded(place(kind))).toBe(OLD);
}, 300_000);

afterAll(async () => {
  await local?.stop();
  expect(local?.escaped ?? []).toEqual([]);
});

describe.skipIf(!HAVE_GIT_ANNEX)("a staged dataset is published", () => {
  test("while it is moved, a clone gets its files and a push of data is refused in words", async () => {
    local.db.run("UPDATE datasets SET storage_location = 'promoting'");
    const clone = await cloneFromBefore("cloned", "meanwhile");
    await ok(nemar(clone, ["dataset", "get"]));
    expect(readFileSync(join(clone, EDF))).toEqual(CONTENT);

    writeFile(clone, "sub-02/eeg/sub-02_task-rest_eeg.edf", "second recording ".repeat(500));
    await git(clone, "annex", "add", "sub-02");
    await git(clone, "commit", "-qm", "Add sub-02");
    const before = local.keys();
    const pushed = await nemar(clone, ["dataset", "push"]);
    expect(pushed.exitCode, pushed.output).toBe(1);
    expect(pushed.output).toContain(`${ID} is being published`);
    expect(local.keys()).toEqual(before);
    local.db.run("UPDATE datasets SET storage_location = 'prepublish'");
  });

  test("a staged file of the wrong size is refused, and the push the refusal names sends it again", async () => {
    const key = `${OLD}${annexKey}`;
    const objects = () => ({
      size: local.s3.current(BUCKET, key)?.data.length,
      where: (local.db.query("SELECT storage_location AS l FROM datasets").get() as { l: string })
        .l,
    });
    const approve = () =>
      nemar(
        local.scratch.root,
        ["admin", "dataset", "publish", "approve", ID, "--resume", "--skip-ci-check", "--yes"],
        { NEMAR_APPROVE_RETRY_DELAY_MS: "0", CI: "", GITHUB_ACTIONS: "" },
      );
    await requestPublication();
    // Cut short behind git-annex's back: its record still says that the file is there.
    local.s3.putObject(BUCKET, key, CONTENT.subarray(0, 100));
    const refused = await approve();
    expect(refused.exitCode, refused.output).toBe(1);
    expect(refused.output).toContain("sent again first: nemar dataset push");
    expect(refused.output).toContain(`File: ${key}`);
    expect(objects()).toEqual({ size: 100, where: "prepublish" });

    await ok(nemar(place("deposit"), ["dataset", "push"]));
    expect(objects()).toEqual({ size: CONTENT.length, where: "prepublish" });
    // A file that is there in full is not sent again, whatever checksum S3 has of it.
    const puts = local.s3.opCount("PutObject");
    local.s3.putObject(BUCKET, key, CONTENT, { noChecksum: true });
    await ok(nemar(place("deposit"), ["dataset", "push"]));
    expect(local.s3.opCount("PutObject")).toBe(puts);
  });

  test("the administrator's approval moves it, in several calls it follows by itself", async () => {
    await requestPublication();
    const calls: string[] = [];
    local.s3.beforeOp("CopyObject", () => {
      calls.push(
        (
          local.db.query("SELECT storage_location AS l FROM datasets").get() as {
            l: string;
          }
        ).l,
      );
    });
    approval = await nemar(
      local.scratch.root,
      ["admin", "dataset", "publish", "approve", ID, "--resume", "--skip-ci-check", "--yes"],
      { NEMAR_APPROVE_RETRY_DELAY_MS: "0" },
    );
    expect(calls).toEqual(["promoting"]);
    const row = local.db.query("SELECT storage_location, visibility FROM datasets").get();
    expect(row, approval.output).toEqual({ storage_location: "public", visibility: "public" });
    expect(approval.output).not.toContain("SHA256E");
    expect(await recorded(bare())).toBe(NEW);
    // Verified and locked where it is now, and still complete where it was.
    expect(local.s3.current(BUCKET, `${NEW}${annexKey}`)?.lock?.mode).toBe("GOVERNANCE");
    expect(local.s3.current(BUCKET, `${OLD}${annexKey}`)?.data.length).toBe(CONTENT.length);
    expect((await local.stranger(`${NEW}${annexKey}`)).status).toBe(200);
    expect((await local.stranger(`${OLD}${annexKey}`)).status).toBe(403);
    // The rest of the publication would make this so.
    local.front.log.length = 0;
  });

  describe.each([
    ["signed in", () => ({})],
    ["signed out", () => ({ NEMAR_CONFIG_DIR: local.signedOut() })],
  ] as Array<[string, () => Record<string, string>]>)("%s", (who, env) => {
    const name = (what: string) => `${what}-${who.replace(" ", "-")}`;

    test("a fresh clone gets the files", async () => {
      const repo = place(name("fresh"));
      await ok(nemar(local.scratch.root, ["dataset", "clone", ID, "--output", repo], env()));
      local.front.log.length = 0;
      await ok(nemar(repo, ["dataset", "get"], env()));
      await expectPublicData(repo);
    });

    test("a download gets the files", async () => {
      const repo = place(name("download"));
      local.front.log.length = 0;
      await ok(nemar(local.scratch.root, ["dataset", "download", ID, "--output", repo], env()));
      await expectPublicData(repo);
    });

    test.each(["cloned", "used"] as const)(
      "a clone from before, only %s, gets the files",
      async (kind) => {
        const repo = await cloneFromBefore(kind, name(kind));
        local.front.log.length = 0;
        await ok(nemar(repo, ["dataset", "get"], env()));
        await expectPublicData(repo);
      },
    );

    // `git annex enableremote` writes the old configuration again under a new date, and git-annex goes by
    // the latest: the time in whole seconds, or one second after the line before it when that is not later.
    // So a line can be dated ahead of the clock, and the dates are given here and not left to the clock. An
    // earlier one than the move's is outdated by the merge alone, which every clone above has shown.
    test.each([
      ["later than the move", 3600],
      ["with the very date of the move", 0],
    ])(
      "a clone from before that was enabled again, by hand or by an older CLI: dated %s",
      async (_when, seconds) => {
        const repo = await cloneFromBefore("used", name(`enabled-again-${seconds}`));
        const moved = await dated(bare(), "git-annex");
        const again = await local.spawned(["git", "annex", "enableremote", "nemar-s3"], repo, {
          GIT_ANNEX_VECTOR_CLOCK: String(moved + seconds),
        });
        expect(again.exitCode, again.output).toBe(0);
        expect(await dated(repo, "git-annex")).toBe(moved + seconds);
        expect(await recorded(repo)).toBe(OLD);
        await git(repo, "fetch", "-q", "origin", "git-annex");
        await git(repo, "annex", "merge");
        // The merge does not outdate a later line. Of two with one date either may win.
        if (seconds > 0) expect(await recorded(repo)).toBe(OLD);
        local.front.log.length = 0;
        await ok(nemar(repo, ["dataset", "get"], env()));
        await expectPublicData(repo);
      },
    );
  });

  test.each([
    ["signed out", "public"],
    // The server names the place then, with credentials for it.
    ["signed in, to one made private again", "private"],
  ])("an old clone that cannot reach origin is left as it is: %s", async (who, visibility) => {
    const repo = await cloneFromBefore("used", `offline-${visibility}`);
    const before = await git(repo, "show", "git-annex:remote.log");
    local.db.query("UPDATE datasets SET visibility = ?").run(visibility);
    renameSync(bare(), `${bare()}.away`);
    try {
      const env = who === "signed out" ? { NEMAR_CONFIG_DIR: local.signedOut() } : {};
      const r = await nemar(repo, ["dataset", "get"], env);
      expect(r.exitCode, r.output).not.toBe(0);
    } finally {
      renameSync(`${bare()}.away`, bare());
      local.db.run("UPDATE datasets SET visibility = 'public'");
    }
    // Above all, the old place was not written again with today's date.
    expect(await git(repo, "show", "git-annex:remote.log")).toBe(before);
    expect(existsSync(join(repo, EDF)) && readFileSync(join(repo, EDF)).equals(CONTENT)).toBe(
      false,
    );
  });

  test("an old clone pushes new data to public storage", async () => {
    const repo = await cloneFromBefore("used", "pusher");
    writeFile(repo, "sub-03/eeg/sub-03_task-rest_eeg.edf", "third recording ".repeat(500));
    await git(repo, "annex", "add", "sub-03");
    const key = await git(repo, "annex", "lookupkey", "sub-03/eeg/sub-03_task-rest_eeg.edf");
    await git(repo, "commit", "-qm", "Add sub-03");
    const r = await nemar(repo, ["dataset", "push", "--pr"]);
    expect(local.keys(), r.output).toContain(`${NEW}${key}`);
    expect(local.keys()).not.toContain(`${OLD}${key}`);
    expect(await recorded(repo)).toBe(NEW);
  });
});
