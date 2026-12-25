/**
 * Before prepare configures `nemar-s3`, the annex-uuid
 * git-annex keeps at the bucket prefix is compared with the `nemar-s3` uuids the dataset's
 * git-annex branch records. An orphan may be adopted; a conflict names both sides and the recovery.
 *
 * Real throughout: `remote.log` comes from real git-annex repositories whose `nemar-s3` is a
 * `type=directory` special remote (the branch side does not care what type it is), and the bucket
 * is the local S3 stand-in, whose marker the CLI reads natively with signed requests (no `aws`
 * CLI, PR #2697), so nothing here is skipped for want of one.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { classifyImportFailure } from "../backend/src/services/import-failure-cause";
import { decideRetryAction } from "../backend/src/services/import-retry";
import { NEMAR_ANNEX_UUID_CONFLICT_MARKER } from "../shared/import-markers";
import {
  NEMAR_S3_REMOTE_NAME,
  type OriginAnnexState,
  annexUuidPreflightAction,
  fetchOriginAnnexBranch,
  preflightBucketAnnexUuid,
  uuidsNamedInRemoteLog,
} from "../src/lib/git-annex/s3-remote";
import { ImportRefused } from "../src/lib/import-markers";
import { initDirectoryRemote, makeScratch, run } from "./helpers/annex-repo";
import { inGerman } from "./helpers/in-german";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const BUCKET = "nemar";
const REGION = "us-east-2";
const scratch = makeScratch("annex-uuid-preflight");
let standin: S3Standin;
let awsEnv: Record<string, string>;
let n = 0;

beforeAll(() => {
  standin = startS3Standin({ region: REGION });
  // The credentials the marker is read with (as prepare passes its own), and the stand-in as
  // its endpoint; nothing of the developer's AWS setup is read.
  awsEnv = {
    AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
    AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForPreflightTest",
    NEMAR_TEST_S3_ENDPOINT: standin.url,
  };
});

afterAll(() => {
  standin.stop();
  scratch.cleanup();
});

async function annexRepo(name: string): Promise<string> {
  n += 1;
  const dir = join(scratch.root, `${name}-${n}`);
  mkdirSync(dir, { recursive: true });
  for (const cmd of [
    ["git", "init", "-q", "-b", "main"],
    ["git", "config", "user.email", "test@test.com"],
    ["git", "config", "user.name", "Test"],
    ["git", "annex", "init", "-q", name],
  ]) {
    const r = await run(cmd, dir);
    if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  }
  return dir;
}

async function nemarS3Uuid(repo: string): Promise<string> {
  const r = await run(["git", "config", `remote.${NEMAR_S3_REMOTE_NAME}.annex-uuid`], repo);
  return r.stdout.trim();
}

/** A repo whose git-annex branch records one `nemar-s3` remote; its uuid. */
async function repoWithRemote(): Promise<{ repo: string; uuid: string }> {
  const repo = await annexRepo("dataset");
  await initDirectoryRemote(scratch.root, repo, NEMAR_S3_REMOTE_NAME);
  return { repo, uuid: await nemarS3Uuid(repo) };
}

function bucketHolds(nemarId: string, uuid: string): void {
  standin.putObject(BUCKET, `${nemarId}/objects/annex-uuid`, new TextEncoder().encode(`${uuid}\n`));
}

function preflight(
  repo: string,
  nemarId: string,
  originAnnex: OriginAnnexState = "absent",
  adoptWhenNothingPushed?: true,
) {
  return preflightBucketAnnexUuid(repo, {
    bucket: BUCKET,
    prefix: `${nemarId}/objects`,
    region: REGION,
    originAnnex,
    adoptWhenNothingPushed,
    env: awsEnv,
  });
}

/** A bare repository holding `repo`'s main and git-annex branches, as a dataset's origin would. */
async function bareOriginOf(repo: string): Promise<string> {
  n += 1;
  const bare = join(scratch.root, `origin-${n}`);
  mkdirSync(bare, { recursive: true });
  await run(["git", "init", "-q", "--bare", "-b", "main"], bare);
  await run(["git", "commit", "-q", "--allow-empty", "-m", "init"], repo);
  await run(["git", "push", "-q", bare, "main", "git-annex"], repo);
  return bare;
}

const OTHER_UUID = "0e6c1f3a-9b1d-4c2e-8f00-000000000001";

function expectManualAdoption(detail: string, id: string): void {
  expect(detail).toContain("Delete nothing.");
  expect(detail).toContain(
    `git annex initremote nemar-s3 type=S3 encryption=none bucket=nemar fileprefix=${id}/objects/ datacenter=us-east-2`,
  );
  expect(detail).toContain(`uuid=${OTHER_UUID}, then git push origin git-annex, then re-run.`);
  expect(detail).not.toContain("aws s3 rm");
}

describe("the bucket's annex-uuid against the git-annex branch", () => {
  test("no marker in the bucket: clear, whatever the branch says", async () => {
    const { repo } = await repoWithRemote();
    expect(await preflight(repo, "on001001")).toEqual({ kind: "clear", bucketUuid: null });
  }, 60_000);

  test("the marker is the branch's one nemar-s3: clear", async () => {
    const { repo, uuid } = await repoWithRemote();
    bucketHolds("on001002", uuid);
    expect(await preflight(repo, "on001002")).toEqual({ kind: "clear", bucketUuid: uuid });
  }, 60_000);

  test("an orphan is refused without opt-in, with the manual adoption procedure", async () => {
    const repo = await annexRepo("no-remote");
    const bare = join(scratch.root, "strict-empty-origin");
    await run(["git", "init", "-q", "--bare", "-b", "main", bare], repo);
    await run(["git", "remote", "add", "origin", bare], repo);
    bucketHolds("on001003", OTHER_UUID);
    const origin = await fetchOriginAnnexBranch(repo);
    expect(origin.state).toBe("absent");
    const result = await preflight(repo, "on001003", origin.state);
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") return;
    expect(result.detail).toContain(`bucket ${OTHER_UUID}; branch none.`);
    expectManualAdoption(result.detail, "on001003");

    // The line the Worker receives, as prepare raises it: annex_uuid_conflict, parked at once.
    const refusal = new ImportRefused(NEMAR_ANNEX_UUID_CONFLICT_MARKER, result.detail);
    expect(refusal.message.length).toBeLessThan(600);
    const classified = classifyImportFailure({ stage: "prepare", lastError: refusal.message });
    expect(classified.cause).toBe("annex_uuid_conflict");
    expect(classified.summary).toContain("Prepare adopts an orphaned marker automatically.");
    expect(classified.summary).not.toContain("aws s3 rm");
    const now = Date.now();
    expect(
      decideRetryAction({
        now,
        verified: { complete: false },
        firstIncompleteAtMs: now,
        lastError: refusal.message,
        recoveryAttempts: 0,
        hasSourceId: true,
      }),
    ).toEqual({ action: "blocklist", reason: "annex_uuid_conflict" });
  }, 60_000);

  test.each([
    { label: "no refs", main: false, id: "on001010" },
    { label: "a main commit", main: true, id: "on001011" },
  ])(
    "an opted-in preflight adopts an orphan when origin holds $label",
    async ({ label, main, id }) => {
      const repo = await annexRepo("adopting");
      const bare = join(scratch.root, `origin-${id}`);
      await run(["git", "init", "-q", "--bare", "-b", "main", bare], repo);
      await run(["git", "remote", "add", "origin", bare], repo);
      if (main) {
        await run(["git", "commit", "-q", "--allow-empty", "-m", label], repo);
        expect(
          (await run(["git", "push", "-q", "origin", "main:refs/heads/main"], repo)).exitCode,
        ).toBe(0);
      }
      const origin = await fetchOriginAnnexBranch(repo);
      expect(origin.state).toBe("absent");
      bucketHolds(id, OTHER_UUID);
      const result = await preflight(repo, id, origin.state, true);
      expect(result).toEqual({ kind: "adopt", bucketUuid: OTHER_UUID });
      expect(annexUuidPreflightAction(result)).toEqual({ adopt: OTHER_UUID });
    },
    60_000,
  );

  test("a malformed orphan is refused without an adoption command", async () => {
    const repo = await annexRepo("malformed");
    bucketHolds("on001012", "not-a-uuid");
    const result = await preflight(repo, "on001012", "absent", true);
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") return;
    expect(result.detail).toContain("bucket not-a-uuid; branch none.");
    expect(result.detail).toContain("The marker is not a uuid.");
    expect(result.detail).not.toContain("git annex initremote");
  }, 60_000);

  test("the branch records a different nemar-s3: refused even with opt-in", async () => {
    const { repo, uuid } = await repoWithRemote();
    bucketHolds("on001004", OTHER_UUID);
    const result = await preflight(repo, "on001004", "absent", true);
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") return;
    expect(result.detail).toContain(`bucket ${OTHER_UUID}; branch ${uuid}.`);
    expectManualAdoption(result.detail, "on001004");
  }, 60_000);

  test("the manual adoption command names the remote being checked", async () => {
    const repo = await annexRepo("dev-remote");
    await initDirectoryRemote(scratch.root, repo, "nemar-s3-dev");
    const id = "on001013";
    bucketHolds(id, OTHER_UUID);
    const result = await preflightBucketAnnexUuid(repo, {
      bucket: BUCKET,
      prefix: `${id}/objects`,
      region: REGION,
      originAnnex: "absent",
      remoteName: "nemar-s3-dev",
      env: awsEnv,
    });
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") return;
    expect(result.detail).toContain("initremote nemar-s3-dev ");
    expect(result.detail).not.toContain("initremote nemar-s3 ");
  }, 60_000);

  test("two nemar-s3 remotes in the branch (#969's duplicate): refused even when one matches", async () => {
    // Two attempts each minted a remote under the same name, and the branches were merged, as
    // Step 4b merges origin's: enableremote would answer "Multiple remotes have that name".
    const a = await repoWithRemote();
    const b = await repoWithRemote();
    await run(["git", "fetch", "-q", b.repo, "git-annex:refs/remotes/other/git-annex"], a.repo);
    const merged = await run(["git", "annex", "merge"], a.repo);
    expect(merged.exitCode).toBe(0);
    bucketHolds("on001005", a.uuid);
    const result = await preflight(a.repo, "on001005");
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") return;
    expect(result.branchUuids.sort()).toEqual([a.uuid, b.uuid].sort());
  }, 60_000);

  test("a failed Step 4b is unchecked, never a conflict, and prepare is told to warn and go on", async () => {
    // Without origin's branch merged, the clone's branch cannot say which remote the bucket is.
    const repo = await annexRepo("unmerged");
    await run(["git", "remote", "add", "origin", join(scratch.root, "missing-origin")], repo);
    const origin = await fetchOriginAnnexBranch(repo);
    expect(origin.state).toBe("failed");
    bucketHolds("on001007", OTHER_UUID);
    const result = await preflight(repo, "on001007", origin.state, true);
    expect(result.kind).toBe("unchecked");
    const action = annexUuidPreflightAction(result);
    expect("warn" in action && action.warn).toContain("could not be fetched or merged");
    if ("warn" in action) expectManualAdoption(action.warn, "on001007");
    expect("refuse" in action).toBe(false);
  }, 60_000);

  test("a git failure reading the branch is unchecked, not 'no remote'", async () => {
    const { repo } = await repoWithRemote();
    bucketHolds("on001008", OTHER_UUID);
    // The blob holding remote.log goes missing: git can list it and cannot read it.
    const blob = (await run(["git", "rev-parse", "git-annex:remote.log"], repo)).stdout.trim();
    const objectPath = join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    chmodSync(objectPath, 0o644);
    rmSync(objectPath);
    const result = await preflight(repo, "on001008");
    expect(result.kind).toBe("unchecked");
    expect(result.kind === "unchecked" && result.reason).toContain("reading remote.log failed");
  }, 60_000);

  test("origin's branch exists and records no nemar-s3: unchecked, never 'remove the marker'", async () => {
    // A clone of a dataset whose origin has a git-annex branch without the remote. That branch
    // should have named it; not finding it is not evidence the marker is stale.
    const source = await annexRepo("origin-without-remote");
    const bare = await bareOriginOf(source);
    n += 1;
    const clone = join(scratch.root, `clone-${n}`);
    // Older git-annex writes a commit during merge in a plain clone and needs a local author.
    const cloned = await run([
      "git",
      "clone",
      "-q",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      bare,
      clone,
    ]);
    expect(cloned.exitCode, cloned.stderr).toBe(0);
    const origin = await fetchOriginAnnexBranch(clone);
    expect(origin.state, origin.error).toBe("merged");
    bucketHolds("on001009", OTHER_UUID);
    const tracking = "refs/remotes/origin/git-annex";
    expect((await run(["git", "update-ref", "-d", tracking], clone)).exitCode).toBe(0);
    const merged = await preflight(clone, "on001009", origin.state, true);
    expect(merged.kind).toBe("unchecked");
    if (merged.kind === "unchecked") expectManualAdoption(merged.reason, "on001009");

    // The remote branch can disappear while the prior tracking ref remains.
    expect((await fetchOriginAnnexBranch(clone)).state).toBe("merged");
    expect((await run(["git", "rev-parse", "--verify", tracking], clone)).exitCode).toBe(0);
    expect((await run(["git", "update-ref", "-d", "refs/heads/git-annex"], bare)).exitCode).toBe(0);
    const absent = await fetchOriginAnnexBranch(clone);
    expect(absent.state).toBe("absent");
    const stale = await preflight(clone, "on001009", absent.state, true);
    expect(stale.kind).toBe("unchecked");
    if (stale.kind === "unchecked") expectManualAdoption(stale.reason, "on001009");
  }, 60_000);

  test("a bucket that cannot be asked is unchecked, never clear and never a conflict", async () => {
    const { repo } = await repoWithRemote();
    bucketHolds("on001006", OTHER_UUID);
    standin.inject("ListObjectsV2", { code: "AccessDenied", status: 403, times: 1 });
    const listing = await preflight(repo, "on001006");
    expect(listing.kind).toBe("unchecked");
    standin.inject("GetObject", { code: "InternalError", status: 500, times: 1 });
    const reading = await preflight(repo, "on001006");
    expect(reading.kind).toBe("unchecked");
    standin.clearFaults();
  }, 60_000);
});

describe("Step 4b says which of merged, absent and failed it reached", () => {
  test("an origin without a git-annex branch is absent; an unreachable one is failed", async () => {
    const withBranch = await annexRepo("has-branch");
    const bareWith = await bareOriginOf(withBranch);
    n += 1;
    const withoutBranch = join(scratch.root, `origin-bare-empty-${n}`);
    mkdirSync(withoutBranch, { recursive: true });
    await run(["git", "init", "-q", "--bare", "-b", "main"], withoutBranch);

    const clone = await annexRepo("step4b");
    await run(["git", "remote", "add", "origin", bareWith], clone);
    expect((await fetchOriginAnnexBranch(clone)).state).toBe("merged");
    await run(["git", "remote", "set-url", "origin", withoutBranch], clone);
    expect((await fetchOriginAnnexBranch(clone)).state).toBe("absent");
    // The same in German: absent is read from a status, never from git's localized message.
    expect((await inGerman(() => fetchOriginAnnexBranch(clone))).state).toBe("absent");
    await run(["git", "remote", "set-url", "origin", join(scratch.root, "no-such-origin")], clone);
    const failed = await fetchOriginAnnexBranch(clone);
    expect(failed.state).toBe("failed");
    expect(failed.error).toBeTruthy();
  }, 60_000);

  // Directory permissions do not bind root, so the failure cannot be induced there.
  test.skipIf(process.getuid?.() === 0)(
    "a fetch that lands and a merge that fails is failed, not merged",
    async () => {
      const source = await annexRepo("merge-source");
      const bare = await bareOriginOf(source);
      const clone = await annexRepo("merge-target");
      await run(["git", "remote", "add", "origin", bare], clone);
      // git-annex cannot write its own state, so `git annex merge` fails after the fetch succeeds.
      const annexDir = join(clone, ".git", "annex");
      chmodSync(annexDir, 0o555);
      try {
        const result = await fetchOriginAnnexBranch(clone);
        expect(result.state).toBe("failed");
      } finally {
        chmodSync(annexDir, 0o755);
      }
    },
    60_000,
  );

  test("what prepare does with each answer", () => {
    expect(annexUuidPreflightAction({ kind: "clear", bucketUuid: null })).toEqual({
      proceed: true,
    });
    expect(
      annexUuidPreflightAction({
        kind: "conflict",
        bucketUuid: OTHER_UUID,
        branchUuids: [],
        detail: "the detail",
      }),
    ).toEqual({ refuse: "the detail" });
  });
});

describe("which uuids remote.log names nemar-s3", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  test("the latest line for each uuid is its configuration", () => {
    const log = [
      `${A} name=nemar-s3 type=S3 timestamp=100s`,
      `${B} name=nemar-s3 type=S3 timestamp=100s`,
      // B renamed away later; A renamed away earlier than its own newest line.
      `${B} name=retired type=S3 timestamp=200s`,
      `${A} name=old type=S3 timestamp=50s`,
    ].join("\n");
    expect(uuidsNamedInRemoteLog(log, "nemar-s3")).toEqual([A]);
  });

  test("other names and blank or broken lines are ignored", () => {
    const log = `\n${A} name=s3-PUBLIC type=S3 timestamp=1s\nnot-a-line\n${B} name=nemar-s3 timestamp=2s\n`;
    expect(uuidsNamedInRemoteLog(log, "nemar-s3")).toEqual([B]);
    expect(uuidsNamedInRemoteLog("", "nemar-s3")).toEqual([]);
  });
});
