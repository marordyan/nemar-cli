/**
 * Upload step 9 renewing its S3 upload credentials through the REAL API client
 * (`requestUploadCredentials`) against a local `Bun.serve` stand-in for
 * `POST /datasets/:id/upload-credentials`, driven through `copyAnnexedToRemote` with real
 * git-annex and a real `directory` special remote named `nemar-s3`.
 *
 * `upload-renew-retry.unit.test.ts` injects the `renewLease` seam; this file closes it: what the
 * step retries is decided by the `ApiError` the client really builds from an HTTP answer, so a
 * gateway's non-JSON 502, a 429 and a 408 reach the retry the way production sends them.
 * The stand-in is the only server these tests talk to (`API_URL_OVERRIDE_ENV`), with an isolated
 * `NEMAR_CONFIG_DIR` holding a fake key.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { requestUploadCredentials } from "../src/lib/api/data";
import { toS3Credentials } from "../src/lib/git-annex/s3-remote";
import { API_URL_SETTING } from "../src/lib/public-url";
import {
  type CredentialLease,
  RENEW_ATTEMPTS,
  leaseFromResponse,
  renewRetryLine,
} from "../src/lib/upload/s3-copy-session";
import { copyAnnexedToRemote, listAnnexedPaths, trackDataFiles } from "../src/lib/upload/transfer";
import {
  directoryInventory,
  directoryPlace,
  initDirectoryRemote,
  makeScratch,
  newDatasetRepo,
  run,
  writeFile,
} from "./helpers/annex-repo";
import { fakeApiKey, makeConfigDir } from "./helpers/nemar-account";

setDefaultTimeout(60_000);

const REMOTE = "nemar-s3";
const DATASET_ID = "nm000900";
const scratch = makeScratch("nemar-renew-retry-api");
const credentials = { accessKeyId: "unused-by-directory-remote", secretAccessKey: "unused" };

/** The HTTP statuses the stand-in answers in turn; the last one repeats. 200 is a fresh 2 h lease. */
let statuses: number[] = [];
let requests: Array<{ method: string; path: string }> = [];

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    requests.push({ method: req.method, path });
    if (req.method !== "POST" || path !== `/datasets/${DATASET_ID}/upload-credentials`) {
      return Response.json({ error: "not stood in" }, { status: 404 });
    }
    const status = statuses[Math.min(requests.length - 1, statuses.length - 1)];
    if (status === 200) {
      return Response.json({
        credentials: {
          access_key_id: "standin-not-a-key",
          secret_access_key: "standin-not-a-secret",
          session_token: "standin-not-a-token",
          expiration: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        },
        s3: { bucket: "standin", region: "us-east-1", prefix: `${DATASET_ID}/objects` },
      });
    }
    // A gateway's 502 is an HTML page, not the API's JSON error.
    if (status === 502) return new Response("<html>Bad gateway</html>", { status });
    return Response.json({ error: status === 403 ? "Forbidden" : "Standin failure" }, { status });
  },
});

const previous: Record<string, string | undefined> = {};
const ENV_NAMES = [API_URL_OVERRIDE_ENV, "NEMAR_CONFIG_DIR", "NEMAR_RENEW_RETRY_DELAY_MS"];

beforeAll(async () => {
  const probe = await run(["git", "annex", "version"]);
  if (probe.exitCode !== 0) throw new Error("git-annex is required for this test file");
  for (const name of ENV_NAMES) previous[name] = process.env[name];
  const url = `http://localhost:${server.port}`;
  process.env[API_URL_OVERRIDE_ENV] = url;
  process.env.NEMAR_CONFIG_DIR = makeConfigDir(fakeApiKey(), url);
  // The waits between renewal tries shrink to 0 ms; the default is 5 s, doubling.
  process.env.NEMAR_RENEW_RETRY_DELAY_MS = "0";
});
afterAll(() => {
  server.stop(true);
  for (const name of ENV_NAMES) {
    if (previous[name] === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = previous[name];
  }
  scratch.cleanup();
});

/** A tracked dataset whose lease is already inside the refresh margin, so step 9 renews first. */
async function datasetNeedingRenewal(name: string) {
  const dir = await newDatasetRepo(scratch.root, name);
  const targets = ["sub-01/eeg/a.edf", "sub-02/eeg/b.edf"].map((path) => {
    writeFile(dir, path, `${path}:`.padEnd(3_000, "x"));
    return { path, size: 3_000, type: "data" as const };
  });
  await initDirectoryRemote(scratch.root, dir, REMOTE);
  expect(
    (
      await trackDataFiles(
        dir,
        targets.map((t) => t.path),
      )
    ).success,
  ).toBe(true);
  return { dir, targets };
}

/** What `uploadDataToS3` hands the step: a renewal that asks the API for new credentials. */
async function renewFromApi(): Promise<CredentialLease> {
  const fresh = await requestUploadCredentials(DATASET_ID);
  return leaseFromResponse(toS3Credentials(fresh.credentials), fresh.credentials.expiration);
}

async function stepAgainst(answers: number[], name: string) {
  statuses = answers;
  requests = [];
  const { dir, targets } = await datasetNeedingRenewal(name);
  const renewed: string[] = [];
  const retries: Array<{ attempt: number; line: string }> = [];
  const outcome = await copyAnnexedToRemote({
    absolutePath: dir,
    remote: REMOTE,
    inventory: directoryInventory(dir, REMOTE),
    checkPlace: directoryPlace(dir, REMOTE),
    addTargets: targets,
    dataFiles: targets,
    jobs: 2,
    credentials,
    lease: { credentials, expiresAtMs: Date.now() },
    renewLease: renewFromApi,
    onCredentialsRenewed: (count, reason) => renewed.push(`${count}:${reason}`),
    onRenewRetry: (attempt, delayMs, error) =>
      retries.push({ attempt, line: renewRetryLine(attempt, delayMs, error) }),
  });
  return { dir, targets, outcome, renewed, retries };
}

describe("copyAnnexedToRemote: renewing through the real API client", () => {
  test("a 500, a non-JSON 502, a 429 and a 408 are each tried again, then the upload completes", async () => {
    const { dir, targets, outcome, renewed, retries } = await stepAgainst(
      [500, 502, 429, 408, 200],
      "api-transient-then-ok",
    );

    // One line per retry, naming what failed and which retry of 7 comes next (0 ms waits here).
    expect(retries.map((r) => r.line)).toEqual([
      "Credential renewal failed (HTTP 500); retry 1/7 in 0 s",
      "Credential renewal failed (HTTP 502); retry 2/7 in 0 s",
      "Credential renewal failed (HTTP 429); retry 3/7 in 0 s",
      "Credential renewal failed (HTTP 408); retry 4/7 in 0 s",
    ]);

    expect(requests).toHaveLength(5);
    expect(requests.every((r) => r.method === "POST")).toBe(true);
    expect(renewed).toHaveLength(1);
    expect(outcome.status).toBe("ok");
    expect(await listAnnexedPaths(dir, REMOTE)).toEqual(new Set(targets.map((t) => t.path)));
  });

  test("a 403 from the API is final: one request, the unchanged message, nothing copied", async () => {
    const { dir, outcome, renewed, retries } = await stepAgainst([403], "api-403");

    expect(requests).toHaveLength(1);
    expect(retries).toHaveLength(0);
    expect(renewed).toHaveLength(0);
    expect(outcome.status).toBe("copy_failed");
    if (outcome.status !== "copy_failed") throw new Error("unreachable");
    expect(outcome.error).toBe("Could not renew upload credentials (close to expiry): Forbidden");
    expect(await listAnnexedPaths(dir, REMOTE)).toEqual(new Set());
  });

  test("a server that keeps answering 500 gets RENEW_ATTEMPTS requests, then the step fails and says so", async () => {
    const { dir, outcome, retries } = await stepAgainst([500], "api-500-always");

    expect(requests).toHaveLength(RENEW_ATTEMPTS);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(outcome.status).toBe("copy_failed");
    if (outcome.status !== "copy_failed") throw new Error("unreachable");
    expect(outcome.error).toBe(
      `Could not renew upload credentials (close to expiry) after ${RENEW_ATTEMPTS} tries: Standin failure`,
    );
    expect(await listAnnexedPaths(dir, REMOTE)).toEqual(new Set());
  });

  test("no answer at all (connection refused) is tried again RENEW_ATTEMPTS times, then the step fails", async () => {
    // A port that was just listening and is not now: the client throws ApiError status 0.
    const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
    const goneUrl = `http://localhost:${gone.port}`;
    gone.stop(true);
    process.env[API_URL_OVERRIDE_ENV] = goneUrl;
    try {
      const { dir, outcome, renewed, retries } = await stepAgainst([200], "api-no-answer");

      expect(requests).toHaveLength(0);
      expect(retries[0]?.line).toBe("Credential renewal failed (no answer); retry 1/7 in 0 s");
      expect(retries).toHaveLength(RENEW_ATTEMPTS - 1);
      expect(renewed).toHaveLength(0);
      expect(outcome.status).toBe("copy_failed");
      if (outcome.status !== "copy_failed") throw new Error("unreachable");
      expect(outcome.error).toBe(
        `Could not renew upload credentials (close to expiry) after ${RENEW_ATTEMPTS} tries: Network error: Could not connect to ${API_URL_SETTING}`,
      );
      expect(await listAnnexedPaths(dir, REMOTE)).toEqual(new Set());
    } finally {
      process.env[API_URL_OVERRIDE_ENV] = `http://localhost:${server.port}`;
    }
  });
});
