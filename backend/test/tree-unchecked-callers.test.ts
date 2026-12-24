// CI TIER: unit-pure
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { PUBLICATION_STEPS, type PublicationStep } from "../../shared/publication-steps";
import { json } from "../../test/helpers/fetch-counter";
import worker from "../src/index";
import { adminRoutes } from "../src/routes/admin";
import { runAnonymitySweep } from "../src/services/anonymity-sweep";
import { enrichDataset } from "../src/services/enrich-dataset";
import { TreeUncheckedError, commitEnrichmentWithBidsignore } from "../src/services/github";
import { generateManifest } from "../src/services/manifest";
import { readBidsDescription, readRepoMetadata } from "../src/services/repo-metadata";
import type { Bindings, Variables } from "../src/types/bindings";
import { recordingBinding } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import {
  type RepositoryFiles,
  githubTreeStandin,
  useTreeStandin,
  wideTree,
} from "./helpers/github-tree-standin";
import { seedScreenedRequest, seedUser } from "./helpers/publication-review";

const REPO = "nm099970";
const PREFIX = `/repos/nemarDatasets/${REPO}`;
const PAT = "tree-test-pat";
const ADMIN = "tree-test-admin-0123456789abcdef0123456789abcdef";
const WEBHOOK = "tree-test-webhook-0123456789abcdef0123456789";
const CONCEPT = `10.82901/nemar.${REPO}`;
const DESCRIPTION = JSON.stringify({ Name: "Tree fixture", BIDSVersion: "1.9.0" });
const README = "# Tree fixture\n\nA BIDS dataset used to test incomplete GitHub listings.\n";
const ROOT_FILES = { "README.md": README, "dataset_description.json": DESCRIPTION };

let db: ReturnType<typeof freshDb>;
let network: ReturnType<typeof useTreeStandin> | undefined;

beforeEach(() => {
  db = freshDb();
});

afterEach(() => {
  const refused = network?.refused ?? [];
  network?.restore();
  network = undefined;
  db.close();
  expect(refused).toEqual([]);
});

function startGitHub(
  files: RepositoryFiles,
  {
    truncateRoot = false,
    ...options
  }: NonNullable<Parameters<typeof githubTreeStandin>[2]> & {
    truncateRoot?: boolean;
  } = {},
) {
  const github = githubTreeStandin(REPO, files, {
    ...options,
    refs: ["main", "v1.0.0"],
    handlers: {
      [`GET ${PREFIX}`]: () => json(200, { default_branch: "main" }),
      [`GET ${PREFIX}/branches/main`]: () =>
        json(200, {
          commit: { sha: github.commitSha, commit: { tree: { sha: github.treeSha() } } },
        }),
      [`POST ${PREFIX}/git/trees`]: () => json(201, { sha: "new-tree" }),
      [`POST ${PREFIX}/git/commits`]: () => json(201, { sha: "new-commit" }),
      [`PATCH ${PREFIX}/git/refs/heads/main`]: () => json(200, {}),
      "GET /__s3/": () => new Response("<ListBucketResult/>"),
      ...options.handlers,
    },
  });
  github.recursiveTruncations.add(github.treeSha());
  if (truncateRoot) github.rootTruncations.add(github.treeSha());
  network = useTreeStandin(github);
  return github;
}

function fixtureEnv(github: ReturnType<typeof githubTreeStandin>): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    EMAIL: recordingBinding().binding,
    GITHUB_RAW_BASE: github.url,
    GITHUB_ADMIN_PAT: PAT,
    AWS_REGION: "us-east-2",
    S3_BUCKET: "tree-test-bucket",
    AWS_ACCESS_KEY_ID: "tree-fixture",
    AWS_SECRET_ACCESS_KEY: "tree-fixture",
    EZID_USERNAME: "tree-fixture",
    EZID_PASSWORD: "tree-fixture",
    EZID_SANDBOX_USERNAME: "tree-fixture",
    EZID_SANDBOX_PASSWORD: "tree-fixture",
    NEMAR_WEBHOOK_TOKEN: WEBHOOK,
    ANTHROPIC_BASE_URL: github.url,
    ANTHROPIC_API_KEY: "tree-fixture",
    ANTHROPIC_WORKSPACE_ID: "tree-fixture",
  } as Bindings;
}

async function seedDataset(concept: string | null = null) {
  const ownerId = await seedUser(db, "tree-owner", "member", "tree-fixture-owner-key");
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility, concept_doi, ezid_status)
     VALUES (?, 'Tree fixture', ?, ?, 'public', ?, 'reserved')`,
    [REPO, ownerId, `nemarDatasets/${REPO}`, concept],
  );
}

function adminRequest(env: Bindings, path: string, body?: Record<string, unknown>) {
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  return app.request(
    path,
    {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    },
    env,
  );
}

async function approve(
  github: ReturnType<typeof githubTreeStandin>,
  resumeAt: PublicationStep,
  {
    concept,
    enrichmentCheck,
    onlyStep,
  }: { concept?: string; enrichmentCheck?: boolean; onlyStep?: boolean } = {},
) {
  await seedUser(db, "tree-admin", "admin", ADMIN);
  const { requestId } = seedScreenedRequest(db, { datasetId: REPO, requestStatus: "approving" });
  db.run("UPDATE datasets SET concept_doi = ? WHERE dataset_id = ?", [concept ?? null, REPO]);
  const completed = onlyStep
    ? PUBLICATION_STEPS.filter((step) => step !== resumeAt)
    : PUBLICATION_STEPS.slice(0, PUBLICATION_STEPS.indexOf(resumeAt));
  db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
    JSON.stringify(completed.filter((step) => !enrichmentCheck || step !== "enrichment_check")),
    requestId,
  ]);
  const response = await adminRequest(
    { ...fixtureEnv(github), ENVIRONMENT: "production" },
    `/admin/publish/${REPO}/approve`,
    { resume: true },
  );
  const progress = db
    .query<
      {
        steps_completed: string;
        current_step: string | null;
        last_error: string | null;
        status: string;
      },
      [number]
    >(
      "SELECT steps_completed, current_step, last_error, status FROM publication_requests WHERE id = ?",
    )
    .get(requestId);
  return { response, progress };
}

describe("unchecked repository trees at their entry points", () => {
  test("manifest generation refuses an unchecked listing", async () => {
    startGitHub(ROOT_FILES, { truncateRoot: true });
    await expect(
      generateManifest(REPO, "1.0.0", PAT, REPO, null, null, { skipGitBackedVerification: true }),
    ).rejects.toBeInstanceOf(TreeUncheckedError);
  });

  test("enrichment writes metadata but leaves participants.tsv alone", async () => {
    const files = {
      ...ROOT_FILES,
      ...wideTree(150),
      "dir-0": wideTree(60),
      "sub-01": { eeg: { "sub-01_task-rest_eeg.edf": "data" } },
    };
    const github = startGitHub(files, {
      handlers: {
        [`PUT ${PREFIX}/contents/.nemar/metadata.json`]: () => json(201, {}),
        "POST /v1/messages": async (request) => {
          const body = await request.text();
          const output = body.includes("blocking_issues")
            ? { valid: true, blocking_issues: [], warnings: [] }
            : { title: "Tree fixture", description: "A small EEG data set." };
          return json(200, {
            content: [{ type: "text", text: JSON.stringify(output) }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        },
      },
    });
    github.recursiveTruncations.add(github.treeSha("dir-0"));
    await seedDataset();
    const outcome = await enrichDataset(fixtureEnv(github), { datasetId: REPO });
    expect(outcome.ok).toBe(true);
    expect(outcome.body).toMatchObject({
      participants_skipped: "tree_unchecked",
      commit_mode: "single",
    });
    expect(outcome.body).not.toHaveProperty("commit_error");
    expect(github.calls).toContainEqual(
      expect.objectContaining({
        method: "PUT",
        path: `${PREFIX}/contents/.nemar/metadata.json`,
      }),
    );
    expect(
      github.calls.some(
        (call) =>
          call.method !== "GET" &&
          (call.path.endsWith("/participants.tsv") ||
            call.body?.includes('"path":"participants.tsv"')),
      ),
    ).toBe(false);
  });

  test("approve passes enrichment_check and edits a root README for a wide tree", async () => {
    let requestsAtPut: ReturnType<typeof githubTreeStandin>["requestedTrees"] = [];
    const github = startGitHub(
      { "README.md": README, ...wideTree(250) },
      {
        handlers: {
          [`PUT ${PREFIX}/contents/README.md`]: () => {
            requestsAtPut = [...github.requestedTrees];
            return json(200, {});
          },
          [`PATCH ${PREFIX}`]: () => json(200, {}),
        },
      },
    );
    const { progress } = await approve(github, "update_readme", {
      concept: CONCEPT,
      enrichmentCheck: true,
    });
    expect(JSON.parse(progress?.steps_completed ?? "[]")).toEqual(
      expect.arrayContaining(["enrichment_check", "update_readme"]),
    );
    const put = github.calls.find(
      (call) => call.method === "PUT" && call.path.endsWith("/README.md"),
    );
    expect(put).toBeDefined();
    expect(atob(JSON.parse(put?.body ?? "{}").content)).toContain(README.trim());
    expect(requestsAtPut).toEqual([{ sha: github.treeSha(), recursive: false }]);
  });

  test("admin DOI refresh returns 503 and file listing returns its read failure", async () => {
    const github = startGitHub({ "README.md": README, ...wideTree(250) });
    await seedDataset(CONCEPT);
    await seedUser(db, "tree-admin", "admin", ADMIN);
    const env = fixtureEnv(github);
    const res = await adminRequest(env, `/admin/datasets/${REPO}/doi/update`, {
      refresh_metadata: true,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "Cannot refresh metadata: the repository tree was not read completely",
      reason: "walk-bound",
    });
    const fileList = await adminRequest(env, `/admin/datasets/${REPO}/files`);
    expect(fileList.status).toBe(500);
    expect(await fileList.json()).toMatchObject({ details: expect.stringContaining("walk-bound") });
    expect(github.calls.some((call) => call.path.startsWith("/id/"))).toBe(false);
  });

  test("DOI refresh refuses unknown enrichment ahead of a confirmed fallback", async () => {
    const github = startGitHub({ ...ROOT_FILES, "nemar_metadata.json": "{}", ...wideTree(250) });
    await seedDataset(CONCEPT);
    await seedUser(db, "tree-admin", "admin", ADMIN);
    const response = await adminRequest(fixtureEnv(github), `/admin/datasets/${REPO}/doi/update`, {
      refresh_metadata: true,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: "walk-bound" });
    expect(github.calls.some((call) => call.path.startsWith("/id/"))).toBe(false);
  });

  test("an unchecked per-version read keeps the successful concept update and skips the version", async () => {
    const conceptPath = `/id/doi:${CONCEPT.toUpperCase()}`;
    const versionPath = `${conceptPath}.V1.0.0`;
    const github = startGitHub(
      { ...ROOT_FILES, ...wideTree(250) },
      {
        handlers: {
          [`POST ${conceptPath}`]: () => {
            github.recursiveTruncations.add(github.treeSha());
            return new Response(`success: doi:${CONCEPT.toUpperCase()}\n_status: reserved\n`);
          },
          [`GET ${conceptPath}`]: () =>
            new Response(`success: doi:${CONCEPT.toUpperCase()}\n_status: reserved\n`),
          [`POST ${versionPath}`]: () => new Response(`success: ${versionPath.slice(4)}\n`),
          [`GET ${versionPath}`]: () => new Response(`success: ${versionPath.slice(4)}\n`),
        },
      },
    );
    github.recursiveTruncations.clear();
    await seedDataset(CONCEPT);
    db.run("INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', ?)", [
      REPO,
      `${CONCEPT}.v1.0.0`,
    ]);
    await seedUser(db, "tree-admin", "admin", ADMIN);
    const response = await adminRequest(fixtureEnv(github), `/admin/datasets/${REPO}/doi/update`, {
      refresh_metadata: true,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      metadata_refreshed: true,
      version_dois_updated: 0,
      warnings: [
        "Version 1.0.0: skipped DOI update (the repository tree was not read completely: walk-bound)",
      ],
    });
    expect(
      github.calls.filter((call) => call.method === "POST" && call.path.startsWith("/id/")),
    ).toEqual([expect.objectContaining({ path: conceptPath })]);
  });

  test("approve refuses to replace a README when the root listing itself is truncated", async () => {
    const github = startGitHub(ROOT_FILES, { truncateRoot: true });
    const { response, progress } = await approve(github, "update_readme", { concept: CONCEPT });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ step: "update_readme" });
    expect(progress?.last_error).toContain("unchecked: listing-truncated");
    expect(github.calls.some((call) => call.method === "PUT")).toBe(false);
    expect(github.requestedTrees).toEqual([{ sha: github.treeSha(), recursive: false }]);
  });

  test("approve tells the caller the required description was unread and sends no DOI write", async () => {
    const github = startGitHub(ROOT_FILES, { truncateRoot: true });
    const { response, progress } = await approve(github, "doi_create");
    const error =
      "the repository tree was not read completely (listing-truncated); dataset_description.json was not among the files read";
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error, step: "doi_create" });
    expect(progress?.last_error).toBe(error);
    expect(github.calls.some((call) => call.path.startsWith("/id/"))).toBe(false);
  });

  test("resume keeps version_doi incomplete when the description cannot be read", async () => {
    const github = startGitHub(ROOT_FILES, { truncateRoot: true });
    const { response, progress } = await approve(github, "version_doi", { concept: CONCEPT });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      step: "version_doi",
      error: expect.stringContaining("dataset_description.json was not among the files read"),
    });
    expect(JSON.parse(progress?.steps_completed ?? "[]")).not.toContain("version_doi");
    expect(github.calls.some((call) => call.path.startsWith("/id/"))).toBe(false);
  });

  test.each([
    ["preferred", true],
    ["legacy after a preferred-path 404", false],
  ] as const)("approve reads %s DOI enrichment with an unchecked tree", async (_, hasPreferred) => {
    const id = `doi:${CONCEPT.toUpperCase()}`;
    const github = startGitHub(
      {
        ...ROOT_FILES,
        ...(hasPreferred && {
          ".nemar": { "metadata.json": '{"keywords":["preferred enrichment keyword"]}' },
        }),
        "nemar_metadata.json": '{"keywords":["legacy enrichment keyword"]}',
        ...wideTree(250),
      },
      {
        handlers: {
          [`PUT /id/${id}`]: () => new Response(`success: ${id}\n_status: reserved\n`),
          [`GET /id/${id}`]: () => new Response(`success: ${id}\n_status: reserved\n`),
        },
      },
    );
    const { response, progress } = await approve(github, "doi_create", { onlyStep: true });
    expect(await response.json()).toMatchObject({
      status: "published",
      steps_completed: expect.arrayContaining(["repo_public", "doi_create"]),
      step_results: [expect.objectContaining({ step: "doi_create", status: "completed" })],
    });
    expect(response.status).toBe(200);
    expect(progress?.last_error).toBeNull();
    expect(github.countByMethodPath[`GET ${PREFIX}/contents/.nemar/metadata.json`]).toBe(1);
    const mint = github.calls.find((call) => call.method === "PUT" && call.path === `/id/${id}`);
    expect(mint?.body).toContain(
      hasPreferred ? "preferred enrichment keyword" : "legacy enrichment keyword",
    );
    expect(mint?.body).not.toContain(
      hasPreferred ? "legacy enrichment keyword" : "preferred enrichment keyword",
    );
  });

  test("the BIDS and repository metadata readers surface unknown input", async () => {
    startGitHub(ROOT_FILES, { truncateRoot: true });
    expect(await readBidsDescription(REPO, PAT, "Fallback")).toMatchObject({
      bidsDescription: { Name: "Fallback" },
      warning:
        "Could not read BIDS metadata: the repository tree was not read completely (listing-truncated)",
    });
    const result = await readRepoMetadata(REPO, PAT, undefined, "Fallback");
    expect(result.bidsDescription).toEqual({ Name: "Fallback" });
    expect(result.warnings[0]).toContain("BIDS metadata unavailable");
    expect(result.warnings[0]).toContain("unchecked: listing-truncated");
  });

  test("a confirmed BIDS description can be read, while unknown enrichment gives a warning", async () => {
    startGitHub({ ...ROOT_FILES, "nemar_metadata.json": "{}", ...wideTree(250) });
    expect(await readBidsDescription(REPO, PAT, "Fallback")).toEqual({
      bidsDescription: JSON.parse(DESCRIPTION),
    });
    const result = await readRepoMetadata(REPO, PAT, undefined, "Fallback");
    expect(result.bidsDescription).toEqual({ Name: "Fallback" });
    expect(result.warnings[0]).toContain("unchecked: walk-bound");
  });

  test("an unread description gives a warning even if repository enrichment is confirmed", async () => {
    const github = startGitHub({
      ".nemar": { "metadata.json": "{}" },
      ...wideTree(150),
      "dir-0": wideTree(60),
    });
    github.recursiveTruncations.add(github.treeSha("dir-0"));
    const result = await readRepoMetadata(REPO, PAT, undefined, "Fallback");
    expect(result.bidsDescription).toEqual({ Name: "Fallback" });
    expect(result.warnings[0]).toContain("unchecked: walk-bound");
  });

  test("the metadata commit reports an unread .bidsignore and leaves it alone", async () => {
    const github = startGitHub(
      { ...ROOT_FILES, ...wideTree(250) },
      {
        handlers: {
          [`PUT ${PREFIX}/contents/.nemar/metadata.json`]: () => json(201, {}),
        },
      },
    );
    const result = await commitEnrichmentWithBidsignore(
      REPO,
      "main",
      ".nemar/metadata.json",
      "{}",
      [".nemar/"],
      "Enrich metadata",
      PAT,
    );
    expect(result).toMatchObject({
      commitMode: "single",
      bidsignoreUpdated: false,
      bidsignoreReadError: expect.stringContaining("unchecked: walk-bound"),
    });
    expect(github.calls.filter((call) => call.method !== "GET")).toEqual([
      expect.objectContaining({ method: "PUT", path: `${PREFIX}/contents/.nemar/metadata.json` }),
    ]);
  });

  test("the anonymity sweep records the deposit files as unchecked", async () => {
    const github = startGitHub({ ...ROOT_FILES, ...wideTree(250) });
    await seedDataset();
    db.run("UPDATE datasets SET anonymous = 1, authors = NULL WHERE dataset_id = ?", [REPO]);
    const result = await runAnonymitySweep(fixtureEnv(github));
    expect(result.results).toEqual([
      expect.objectContaining({
        dataset_id: REPO,
        status: "unverifiable",
        unchecked: expect.arrayContaining(["deposit_files"]),
      }),
    ]);
    expect(github.requestedTrees).toHaveLength(2);
  });

  test("the version DOI callback reports the manifest failure without writing a manifest", async () => {
    const id = `doi:${CONCEPT.toUpperCase()}`;
    const versionId = `${id}.V1.0.0`;
    const ezid = (identifier: string) => new Response(`success: ${identifier}\n_status: public\n`);
    const github = startGitHub(ROOT_FILES, {
      truncateRoot: true,
      handlers: {
        [`PUT /id/${versionId}`]: () => ezid(versionId),
        [`POST /id/${versionId}`]: () => ezid(versionId),
        [`GET /id/${versionId}`]: () => ezid(versionId),
        [`POST /id/${id}`]: () => ezid(id),
        [`GET /id/${id}`]: () => ezid(id),
        [`PUT /__s3/${REPO}/version/v1.0.0.json`]: () => new Response(null, { status: 200 }),
      },
    });
    await seedDataset(CONCEPT);
    const work: Promise<unknown>[] = [];
    const response = await worker.fetch(
      new Request(`${github.url}/webhooks/publish-version-doi`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Token": WEBHOOK },
        body: JSON.stringify({
          dataset_id: REPO,
          version: "1.0.0",
          release_url: `https://github.com/nemarDatasets/${REPO}/releases/tag/v1.0.0`,
        }),
      }),
      fixtureEnv(github),
      {
        waitUntil: (promise: Promise<unknown>) => {
          work.push(promise);
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(work);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: "Version DOI published successfully",
      manifest_generated: false,
      manifest_error: expect.stringContaining(
        `the tree of ${REPO}@v1.0.0 is unchecked: listing-truncated`,
      ),
    });
    expect(db.query("SELECT status FROM manifest_jobs").all()).toEqual([]);
    expect(
      github.calls.some((call) => call.method === "PUT" && call.path.startsWith("/__s3/")),
    ).toBe(false);
  });

  function startTwoLockBatches() {
    const id = `doi:${CONCEPT.toUpperCase()}`;
    const versionId = `${id}.V1.0.0`;
    const manifestPath = `/__s3/${REPO}/version/v1.0.0.json`;
    const firstKey = `${REPO}/objects/first`;
    const secondKey = `${REPO}/objects/second`;
    const pageToken = "lock-page-2";
    let doiStatus: "reserved" | "public" | undefined;
    const ezid = (identifier: string, status = "public") =>
      new Response(`success: ${identifier}\n_status: ${status}\n`);
    const github = startGitHub(
      { ...ROOT_FILES, ...wideTree(250) },
      {
        handlers: {
          "GET /__s3/": (request) => {
            const query = new URL(request.url).searchParams;
            const contents = (key: string) =>
              `<Contents><Key>${key}</Key><Size>1</Size></Contents>`;
            const page = !query.has("max-keys")
              ? contents(firstKey) + contents(secondKey)
              : query.get("continuation-token") === pageToken
                ? contents(secondKey)
                : `${contents(firstKey)}<IsTruncated>true</IsTruncated><NextContinuationToken>${pageToken}</NextContinuationToken>`;
            return new Response(`<ListBucketResult>${page}</ListBucketResult>`);
          },
          [`PUT /__s3/${firstKey}`]: () => new Response(null, { status: 200 }),
          [`PUT /__s3/${secondKey}`]: () => new Response(null, { status: 200 }),
          [`PUT /id/${versionId}`]: () => {
            if (doiStatus)
              return new Response("error: identifier already exists\n", { status: 400 });
            doiStatus = "reserved";
            return ezid(versionId, doiStatus);
          },
          [`POST /id/${versionId}`]: () => {
            doiStatus = "public";
            return ezid(versionId, doiStatus);
          },
          [`GET /id/${versionId}`]: () => ezid(versionId, doiStatus),
          [`POST /id/${id}`]: () => ezid(id),
          [`GET /id/${id}`]: () => ezid(id),
          [`PUT ${manifestPath}`]: () => new Response(null, { status: 200 }),
        },
      },
    );
    return {
      github,
      versionId,
      manifestPath,
      firstKey,
      secondKey,
      pageToken,
      doiStatus: () => doiStatus,
    };
  }

  test("two lock batches attempt the manifest once, then resume writes it for the existing DOI", async () => {
    const { github, versionId, manifestPath, firstKey, secondKey, pageToken, doiStatus } =
      startTwoLockBatches();
    const { response, progress } = await approve(github, "version_doi", { concept: CONCEPT });
    const manifestError = `the tree of ${REPO}@v1.0.0 is unchecked: walk-bound after 2 tree requests`;
    expect(doiStatus()).toBe("public");
    expect(response.status).toBe(200);
    const firstBatch = await response.json();
    expect(firstBatch).toMatchObject({
      step: "s3_lock",
      hasMore: true,
      manifest_generated: false,
      manifest_error: manifestError,
      s3_lock_continuation_token: pageToken,
      s3_lock_total: 2,
      s3_lock_batch_count: 1,
    });
    const tagRead = `GET ${PREFIX}/commits/v1.0.0`;
    // One tagged tree read for the DOI metadata and one for manifest generation.
    expect(github.countByMethodPath[tagRead]).toBe(2);
    expect(progress).toMatchObject({ current_step: "version_doi", last_error: manifestError });

    const lastBatch = await adminRequest(
      { ...fixtureEnv(github), ENVIRONMENT: "production" },
      `/admin/publish/${REPO}/approve`,
      {
        resume: true,
        s3_lock_continuation_token: firstBatch.s3_lock_continuation_token,
        s3_lock_total: firstBatch.s3_lock_total,
      },
    );
    expect(lastBatch.status).toBe(200);
    expect(github.countByMethodPath[tagRead]).toBe(2);
    expect(github.countByMethodPath[`PUT /__s3/${firstKey}`]).toBe(1);
    expect(github.countByMethodPath[`PUT /__s3/${secondKey}`]).toBe(1);
    const failed = await lastBatch.json();
    expect(failed).toMatchObject({
      status: "approving",
      manifest_generated: false,
      manifest_error: manifestError,
      s3_lock_batch_count: 1,
      warning: expect.stringContaining("--resume"),
      step_results: expect.arrayContaining([
        expect.objectContaining({ step: "version_doi", status: "failed", error: manifestError }),
      ]),
    });
    expect(failed.steps_completed).not.toContain("version_doi");
    const afterLock = db
      .query<
        { status: string; current_step: string; last_error: string; steps_completed: string },
        []
      >("SELECT status, current_step, last_error, steps_completed FROM publication_requests")
      .get();
    expect(afterLock).toMatchObject({
      status: "approving",
      current_step: "version_doi",
      last_error: manifestError,
    });
    expect(JSON.parse(afterLock?.steps_completed ?? "[]")).toEqual(failed.steps_completed);
    expect(failed.steps_completed).toEqual(expect.arrayContaining(["s3_lock", "sync_nemar"]));
    expect(github.calls.filter((call) => call.path === manifestPath)).toEqual([]);

    github.recursiveTruncations.clear();
    const resumed = await adminRequest(
      { ...fixtureEnv(github), ENVIRONMENT: "production" },
      `/admin/publish/${REPO}/approve`,
      { resume: true },
    );
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({
      status: "published",
      manifest_generated: true,
      steps_completed: PUBLICATION_STEPS,
      step_results: [expect.objectContaining({ step: "version_doi", status: "completed" })],
    });
    expect(db.query("SELECT status, last_error FROM publication_requests").get()).toEqual({
      status: "published",
      last_error: null,
    });
    const uploads = github.calls.filter(
      (call) => call.method === "PUT" && call.path === manifestPath,
    );
    expect(uploads).toHaveLength(1);
    expect(JSON.parse(uploads[0].body ?? "{}")).toMatchObject({
      doi: `${CONCEPT}.v1.0.0`,
      files: {
        "dataset_description.json": expect.any(Object),
        "dir-249/file.txt": expect.any(Object),
      },
    });
    expect(
      github.calls.filter((call) => call.method === "POST" && call.path === `/id/${versionId}`),
    ).toHaveLength(1);
  });

  test("two lock batches finalize after a successful manifest without a version_doi failure", async () => {
    const { github, manifestPath, firstKey, secondKey, pageToken } = startTwoLockBatches();
    github.recursiveTruncations.clear();
    const { response, progress } = await approve(github, "version_doi", { concept: CONCEPT });
    expect(response.status).toBe(200);
    const firstBatch = await response.json();
    expect(firstBatch).toMatchObject({
      step: "s3_lock",
      hasMore: true,
      manifest_generated: true,
      s3_lock_continuation_token: pageToken,
      s3_lock_total: 2,
      s3_lock_batch_count: 1,
      step_results: expect.arrayContaining([
        expect.objectContaining({ step: "version_doi", status: "completed" }),
      ]),
    });
    expect(progress).toMatchObject({ status: "approving", last_error: null });

    const lastBatch = await adminRequest(
      { ...fixtureEnv(github), ENVIRONMENT: "production" },
      `/admin/publish/${REPO}/approve`,
      {
        resume: true,
        s3_lock_continuation_token: firstBatch.s3_lock_continuation_token,
        s3_lock_total: firstBatch.s3_lock_total,
      },
    );
    expect(lastBatch.status).toBe(200);
    const finalized = await lastBatch.json();
    expect(finalized).toMatchObject({
      status: "published",
      steps_completed: PUBLICATION_STEPS,
      s3_lock_total: 2,
      s3_lock_batch_count: 1,
    });
    expect(finalized.step_results).not.toContainEqual(
      expect.objectContaining({ step: "version_doi" }),
    );
    expect(finalized).not.toHaveProperty("manifest_error");
    expect(db.query("SELECT status, last_error FROM publication_requests").get()).toEqual({
      status: "published",
      last_error: null,
    });
    for (const path of [manifestPath, `/__s3/${firstKey}`, `/__s3/${secondKey}`]) {
      expect(github.countByMethodPath[`PUT ${path}`]).toBe(1);
    }
  });
});
