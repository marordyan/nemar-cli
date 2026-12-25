/**
 * A staged deposit from end to end (ADR 0194, #3321): the real CLI in subprocesses, the real Worker
 * with the switch on, real git-annex, and local stand-ins for everything outside.
 *
 * The harness, and what of it is real, is `helpers/local-nemar.ts`.
 *
 * CI TIER: process. No request leaves the machine.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFile } from "./helpers/annex-repo";
import { gitAnnexGate } from "./helpers/git-annex-gate";
import { BUCKET, type LocalNemar, startLocalNemar } from "./helpers/local-nemar";

setDefaultTimeout(300_000);

const HAVE_GIT_ANNEX = gitAnnexGate("test/prepublish-deposit-cli.test.ts");
const REPO_ROOT = join(import.meta.dir, "..");
const EDF = "sub-01/eeg/sub-01_task-rest_eeg.edf";
const ATTEST = ["--deposit-type", "owner", "--key-status", "destroyed", "--confirm-deidentified"];

let local: LocalNemar;
let db: LocalNemar["db"];
let s3: LocalNemar["s3"];
let front: LocalNemar["front"];
let origins: string;
let git: LocalNemar["git"];
let nemar: LocalNemar["nemar"];
let spawned: LocalNemar["spawned"];
let keys: LocalNemar["keys"];

beforeAll(async () => {
  if (!HAVE_GIT_ANNEX) return;
  local = await startLocalNemar("nemar-prepublish-cli");
  ({ db, s3, front, origins, git, nemar, spawned, keys } = local);
});

afterAll(() => local?.stop());

function deposit(name: string): string {
  const dir = join(local.scratch.root, name);
  cpSync(join(REPO_ROOT, "test/fixtures/bids-minimal"), dir, { recursive: true });
  return dir;
}

const upload = (dir: string, name: string) =>
  nemar(local.scratch.root, [
    "dataset",
    "upload",
    dir,
    "--yes",
    "--skip-validation",
    "--skip-orcid",
    "--name",
    name,
    ...ATTEST,
  ]);

const newest = () =>
  db.query("SELECT dataset_id, storage_location FROM datasets ORDER BY id DESC LIMIT 1").get() as {
    dataset_id: string;
    storage_location: string;
  };

/** Everything a session asked for stayed under the dataset's own objects, and was allowed. */
function expectSessionsConfined(id: string): void {
  const objects = `prepublish/${id}/objects/`;
  const sessions = front.log.filter((r) => r.who === "session");
  expect(sessions.length).toBeGreaterThan(0);
  expect(sessions.filter((r) => !(r.key || r.prefix || "").startsWith(objects))).toEqual([]);
  expect(sessions.filter((r) => r.status === 403)).toEqual([]);
}

/** Nothing is stored outside `prepublish/`, and a stranger can read none of it. */
async function expectAllStaged(): Promise<void> {
  expect(keys().length).toBeGreaterThan(0);
  expect(keys().filter((k) => !k.startsWith("prepublish/"))).toEqual([]);
  for (const key of keys()) {
    expect((await local.stranger(key)).status).toBe(403);
  }
}

describe.skipIf(!HAVE_GIT_ANNEX)("a deposit with the switch on, through the CLI", () => {
  let id: string;
  let annexKey: string;
  let clone: string;
  let depositDir: string;

  test("an upload that fails at S3 leaves the dataset staged, and the re-run finishes it there", async () => {
    depositDir = deposit("deposit");
    const policyBefore = front.bucketPolicy();
    front.failSessionWrites(/SHA256E/);
    const first = await upload(depositDir, "Staged deposit");
    front.failSessionWrites(null);
    expect(first.exitCode, first.output).toBe(1);
    ({ dataset_id: id } = newest());
    expect(newest().storage_location).toBe("prepublish");
    expect(keys().filter((k) => k.includes("SHA256E"))).toEqual([]);

    const again = await upload(depositDir, "Staged deposit");
    expect(again.exitCode, again.output).toBe(0);
    expect(again.output).toContain(`Resuming upload: ${id}`);
    expect(newest().dataset_id).toBe(id);
    annexKey = await git(depositDir, "annex", "lookupkey", EDF);
    expect(keys().sort()).toEqual(
      [
        "prepublish/access-probe.txt",
        `prepublish/${id}/objects/annex-uuid`,
        `prepublish/${id}/objects/${annexKey}`,
      ].sort(),
    );
    // git-annex took the uuid the server wrote, and records the staged place for every clone.
    const uuid = await git(depositDir, "config", "remote.nemar-s3.annex-uuid");
    const marker = s3.current(BUCKET, `prepublish/${id}/objects/annex-uuid`);
    expect(new TextDecoder().decode(marker?.data)).toBe(uuid);
    expect(s3.versions(BUCKET, `prepublish/${id}/objects/annex-uuid`)).toHaveLength(1);
    const log = await git(join(origins, `${id}.git`), "show", "git-annex:remote.log");
    expect(log).toContain(`fileprefix=prepublish/${id}/objects/`);
    expectSessionsConfined(id);
    await expectAllStaged();
    expect(front.bucketPolicy()).toBe(policyBefore);
  });

  test("a download gets the data from the staged place", async () => {
    front.log.length = 0;
    clone = join(local.scratch.root, "clone");
    const r = await nemar(local.scratch.root, ["dataset", "download", id, "--output", clone]);
    expect(r.exitCode, r.output).toBe(0);
    expect(readFileSync(join(clone, EDF))).toEqual(
      readFileSync(join(REPO_ROOT, "test/fixtures/bids-minimal", EDF)),
    );
    expect(
      front.log.some((l) => l.who === "session" && l.key.endsWith(annexKey) && l.status === 200),
    ).toBe(true);
    expectSessionsConfined(id);
  });

  test("a push from the clone sends new data to the staged place", async () => {
    writeFile(clone, "sub-02/eeg/sub-02_task-rest_eeg.edf", "second recording ".repeat(500));
    await git(clone, "annex", "add", "sub-02");
    await git(clone, "commit", "-qm", "Add sub-02");
    front.log.length = 0;
    const r = await nemar(clone, ["dataset", "push"]);
    expect(r.exitCode, r.output).toBe(0);
    const key = await git(clone, "annex", "lookupkey", "sub-02/eeg/sub-02_task-rest_eeg.edf");
    expect(keys()).toContain(`prepublish/${id}/objects/${key}`);
    expectSessionsConfined(id);
    await expectAllStaged();
  });

  test("a git-only push from a new clone asks the server where the data is, and goes through", async () => {
    // git-annex 10.20261113 and later holds the remote unverified; the push has no credentials whose
    // answer names the place, so the server is asked. On an older git-annex nothing is asked.
    const fresh = join(local.scratch.root, "metadata-only");
    const got = await nemar(local.scratch.root, ["dataset", "clone", id, "--output", fresh]);
    expect(got.exitCode, got.output).toBe(0);
    writeFile(fresh, "CHANGES", "1.0.1 A note\n");
    await git(fresh, "add", "CHANGES");
    await git(fresh, "commit", "-qm", "Add CHANGES");
    const gated = await spawned(["git", "config", "remote.nemar-s3.annex-verified"], fresh);
    if (gated.exitCode === 0 && gated.output.trim() !== "verified") {
      // The clone names the staged place and the server the public one: the clone does not decide.
      db.query("UPDATE datasets SET storage_location = 'public' WHERE dataset_id = ?").run(id);
      const refused = await nemar(fresh, ["dataset", "push", "--no-s3"]);
      db.query("UPDATE datasets SET storage_location = 'prepublish' WHERE dataset_id = ?").run(id);
      expect(refused.exitCode, refused.output).toBe(1);
      expect(refused.output).toContain("NEMAR did not vouch for it");
    } else {
      console.log("[prepublish-deposit-cli] no unverified remote here; its refusal is not asked");
    }
    const r = await nemar(fresh, ["dataset", "push", "--no-s3"]);
    expect(r.exitCode, r.output).toBe(0);
  });

  test("a folder set up for another dataset is stopped before anything is sent, and both ways out work", async () => {
    // A first upload fails at S3, its .nemar folder is deleted, and the next upload, under another
    // name, creates another dataset.
    const dir = deposit("two data'sets");
    front.failSessionWrites(/SHA256E/);
    expect((await upload(dir, "Attempt one")).exitCode).toBe(1);
    front.failSessionWrites(null);
    const one = newest().dataset_id;
    rmSync(join(dir, ".nemar"), { recursive: true });
    const before = keys();
    const stopped = await upload(dir, "Attempt two");
    const two = newest().dataset_id;
    expect(two).not.toBe(one);
    expect(stopped.exitCode, stopped.output).toBe(1);
    expect(stopped.output).toContain(`is the storage of another dataset, ${one}`);
    expect(stopped.output).toContain("Nothing was sent.");
    expect(stopped.output).not.toContain("Re-run the command to retry");
    // The server prepared the second dataset's marker; nothing else is new.
    expect(keys().filter((k) => !before.includes(k))).toEqual([
      `prepublish/${two}/objects/annex-uuid`,
    ]);

    // The copy, made with the command as printed, goes to the second dataset.
    const printed = /^ +(rsync .+)$/m.exec(stopped.output)?.[1] as string;
    const copied = await spawned(["sh", "-c", printed], dir);
    expect(copied.exitCode, `${printed}\n${copied.output}`).toBe(0);
    const fresh = await upload(`${dir}-copy`, "Attempt two");
    expect(fresh.exitCode, fresh.output).toBe(0);
    expect(keys().filter((k) => k.startsWith(`prepublish/${two}/objects/`))).toHaveLength(2);

    // And the folder itself, without .nemar and under the first name, goes on with the first.
    rmSync(join(dir, ".nemar"), { recursive: true });
    const resumed = await upload(dir, "Attempt one");
    expect(resumed.exitCode, resumed.output).toBe(0);
    expect(keys().filter((k) => k.startsWith(`prepublish/${one}/objects/`))).toHaveLength(2);
    await expectAllStaged();
  });

  test("the sandbox training goes to the staged place as well", async () => {
    front.log.length = 0;
    const r = await nemar(local.scratch.root, ["sandbox"], {
      NEMAR_CONFIG_DIR: local.account("untrained", false),
    });
    const { dataset_id, storage_location } = newest();
    expect(r.exitCode, r.output).toBe(0);
    expect(dataset_id).not.toBe(id);
    expect(storage_location).toBe("prepublish");
    expect(keys().filter((k) => k.startsWith(`prepublish/${dataset_id}/objects/`)).length).toBe(2);
    expectSessionsConfined(dataset_id);
    await expectAllStaged();
  });
});
