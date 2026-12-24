/**
 * Enrichment validates MeSH keywords against the local mirror in `env.DB`, so an NLM and OLS4
 * outage no longer leaves a keyword unchecked when the mirror can answer.
 *
 * The real `enrichDataset` runs with a Miniflare D1 (the implementation `wrangler --local` runs)
 * as `env.DB`, every migration applied and the committed desc2026 excerpt served through the
 * production store functions. One local `Bun.serve` stand-in plays GitHub (through
 * `NEMAR_GITHUB_API_URL`), the Claude Messages API (through `ANTHROPIC_BASE_URL`), and NLM and
 * OLS4 (through `MESH_NLM_BASE_URL` and `MESH_OLS_BASE_URL`), which fail every request. The model
 * returns the entry term `EEG` tagged MeSH.
 *
 * The validation call (Stage 3) is answered with an error, so the run keeps Stage 2b's output as
 * its final metadata and no correction round or GitHub issue follows.
 *
 * CI TIER: unit-pure. Offline: the only network is the loopback stand-in.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { type FakeGithubServer, json, startFakeGithub } from "../../test/helpers/fetch-counter";
import { enrichDataset } from "../src/services/enrich-dataset";
import type { Bindings } from "../src/types/bindings";
import { loadMeshFixture } from "./helpers/mesh-mirror";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne } from "./helpers/miniflare-lifecycle";

const REPO = "nm099991";
const COMMIT_SHA = "c0".repeat(20);
const TREE_SHA = "e0".repeat(20);
const README = "# A study\n\nScalp recordings of resting-state brain activity in adults.\n";
const DESCRIPTION = { Name: "A study", BIDSVersion: "1.9.0", Authors: ["Ada Lovelace"] };
const MODEL_OUTPUT = {
  description: "Resting-state scalp recordings from adults.",
  keywords: [{ term: "EEG", subject_scheme: "MeSH" }, { term: "resting state" }],
};

const blob = (text: string) =>
  json(200, { content: Buffer.from(text).toString("base64"), encoding: "base64" });

let fake: FakeGithubServer;
let db: D1Database;
let messagesCalls = 0;

beforeAll(() => {
  fake = startFakeGithub({
    [`GET /repos/nemarDatasets/${REPO}`]: () => json(200, { default_branch: "main" }),
    [`GET /repos/nemarDatasets/${REPO}/commits/main`]: () =>
      json(200, { sha: COMMIT_SHA, commit: { tree: { sha: TREE_SHA } } }),
    [`GET /repos/nemarDatasets/${REPO}/git/trees/${TREE_SHA}`]: () =>
      json(200, {
        sha: TREE_SHA,
        truncated: false,
        tree: ["README.md", "dataset_description.json", "participants.tsv"].map((path) => ({
          path,
          mode: "100644",
          type: "blob",
          sha: `blob-${path}`,
          size: 10,
        })),
      }),
    [`GET /repos/nemarDatasets/${REPO}/git/blobs/blob-README.md`]: () => blob(README),
    [`GET /repos/nemarDatasets/${REPO}/git/blobs/blob-dataset_description.json`]: () =>
      blob(JSON.stringify(DESCRIPTION)),
    [`GET /repos/nemarDatasets/${REPO}/git/blobs/blob-participants.tsv`]: () =>
      blob("participant_id\nsub-01\n"),
    // The first model call is Stage 2's extraction; any later one is Stage 3's validation, refused
    // so the run ends with Stage 2b's metadata.
    "POST /v1/messages": () => {
      messagesCalls++;
      if (messagesCalls > 1) return json(500, { error: "the test stops validation here" });
      return json(200, {
        content: [{ type: "text", text: JSON.stringify(MODEL_OUTPUT) }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
    "GET /mesh/lookup/descriptor": () => new Response("down", { status: 503 }),
    "GET /api/search": () => new Response("down", { status: 503 }),
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = fake.url;
});

/**
 * The file's Miniflare: one database with every migration applied, the dataset's rows, and the
 * committed desc2026 excerpt. The start runs again on a replacement; the test reads `db` in its
 * `beforeEach`.
 */
const kept = keepMiniflareForFile({
  start: () =>
    startMiniflareWithD1Template(
      ["enrich-mesh-mirror"],
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases: { DB: "enrich-mesh-mirror" },
        }),
      async (mf) => {
        const mirrorDb = (await mf.getD1Database("DB")) as unknown as D1Database;
        await loadMeshFixture(mirrorDb, new Date());
        await mirrorDb
          .prepare(
            `INSERT INTO users (id, username, email, github_username, status, role)
             VALUES (7, 'owner', 'owner@example.org', 'owner-gh', 'approved', 'user')`,
          )
          .run();
        await mirrorDb
          .prepare(
            `INSERT INTO datasets (dataset_id, name, description, owner_user_id, status, visibility,
                                   is_sandbox, github_repo)
             VALUES (?, 'A study', 'description', 7, 'active', 'public', 0, ?)`,
          )
          .bind(REPO, `nemarDatasets/${REPO}`)
          .run();
        return { db: mirrorDb };
      },
    ),
  probe: ({ db }) => selectOne(db),
});

beforeEach(() => {
  db = kept.current.db;
});

afterAll(() => {
  fake.stop();
  Reflect.deleteProperty(globalThis, "NEMAR_GITHUB_API_URL");
});

/** Run `fn` while collecting what it writes through console.log. */
async function captureLog<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = original;
  }
}

describe("Stage 2b answers from the mirror while NLM and OLS4 are down", () => {
  test("an LLM keyword EEG is written as Electroencephalography with its value_uri", async () => {
    const env = {
      DB: db,
      ANTHROPIC_API_KEY: "test-key",
      ANTHROPIC_BASE_URL: fake.url,
      ANTHROPIC_WORKSPACE_ID: "wrkspc_test",
      GITHUB_ADMIN_PAT: "fake-pat",
      MESH_NLM_BASE_URL: fake.url,
      MESH_OLS_BASE_URL: fake.url,
    } as unknown as Bindings;
    const { result: out, lines } = await captureLog(() =>
      enrichDataset(env, { datasetId: REPO, clientCommits: true }),
    );
    expect(out.ok).toBe(true);
    // The mirror decided, so neither live source was asked.
    expect(fake.countByMethodPath["GET /mesh/lookup/descriptor"] ?? 0).toBe(0);
    expect(fake.countByMethodPath["GET /api/search"] ?? 0).toBe(0);

    const row = await db
      .prepare("SELECT enrichment_json FROM datasets WHERE dataset_id = ?")
      .bind(REPO)
      .first<{ enrichment_json: string | null }>();
    const written = JSON.parse(row?.enrichment_json ?? "{}") as {
      keywords?: Array<Record<string, unknown>>;
    };
    expect(written.keywords).toContainEqual({
      term: "Electroencephalography",
      subject_scheme: "MeSH",
      scheme_uri: "https://id.nlm.nih.gov/mesh/",
      value_uri: "http://id.nlm.nih.gov/mesh/D004569",
    });
    expect(written.keywords).toContainEqual({ term: "resting state" });
    expect(lines).toContain(
      '[llm-enrich]   MeSH corrected: "EEG" -> "Electroencephalography" (mirror)',
    );
  });
});
