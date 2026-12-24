/**
 * Staging the serving index for a run of the archive (ADR 0141, epic #2324 phase B2b), over a real migrated
 * database, Miniflare's R2 through the Worker's own bindings and the real local S3 interface the presigned
 * addresses are signed for, with a real loopback server standing in for the two EXTERNAL services (GitHub's tag
 * lookup, and the serving copy's `index.json`). It says:
 *
 *  (a) the index is staged only when its own `source_commit` is exactly the tag's commit: the exact bytes are
 *      kept under their SHA-256, and the size and digest are the bytes';
 *  (b) an index of another commit is refused, and so is one that differs from the tag by metadata only (the
 *      Zarr input's `metadata_only` allowance is never asked for: no compare is requested);
 *  (c) every other failure is a word, and none refuses the run; the tag's commit is the dispatcher's, read before
 *      staging for every run of the archive: a GitHub fault defers the run for as long as it lasts and an absent
 *      tag refuses it (ADR 0143), so staging is handed the commit and asks GitHub nothing;
 *  (d) nemar-ica's archive job carries the index's path and the tag's commit, and records the digest or the word;
 *  (e) the launch specification carries a staged index, and nothing of an absent one;
 *  (f) the serving index route signs the copy the RECORDED specification names, and refuses every other job
 *      with the one answer of the launcher's door.
 *
 * The dispatch is exercised through the functions it calls, in its order: `stageServingIndex`, `recipeJobSpec`,
 * `createJob`, `buildLaunch` (a run through the admin route is `compute-pipeline-input.test.ts`'s).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  RECIPE_SERVING_INDEX_FLAG,
  RECIPE_SOURCE_COMMIT_FLAG,
  recipeArguments,
} from "../../shared/compute-recipes";
import {
  COMPUTE_SERVING_INDEX_MAX_BYTES,
  PIPELINES_TAPIS_OWNER,
} from "../../shared/contract/compute";
import { COMPUTE_PIPELINE_REFUSAL_STATUS } from "../../shared/contract/compute-admin";
import {
  SERVING_INDEX_CONTAINER_PATH,
  decodeLaunchSpecEnv,
  launchStagedBytes,
} from "../../shared/contract/compute-launch";
import { publicStorageRoot } from "../../shared/storage-location";
import { createJob } from "../src/services/compute-jobs";
import { LAUNCH_DATASET_LIMITS, buildLaunch } from "../src/services/compute-lifecycle";
import {
  SERVING_INDEX_DEFERRED_WORD,
  SOURCE_COMMIT_DEFERRED_WORD,
  dispatchPipelineJob,
  recipeJobSpec,
  servingIndexForRun,
  servingIndexRefusal,
  sourceCommitForRun,
  sourceCommitRefusal,
} from "../src/services/compute-pipeline";
import { servingIndexKey } from "../src/services/compute-records";
import { signComputeToken } from "../src/services/compute-tokens";
import { __resetInstallationTokenCacheForTests } from "../src/services/github-auth";
import { getZarrIndex, getZarrIndexResponse } from "../src/services/s3";
import {
  SERVING_INDEX_DEFER_MINUTES,
  SERVING_INDEX_FAULT_REASONS,
  isServingIndexFault,
  stageServingIndex,
} from "../src/services/serving-index-staging";
import {
  SERVING_INDEX_MAX_GITATTRIBUTES_FILES,
  isNemarOwnedMetadataPath,
} from "../src/services/zarr-source-check";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_RESET_BUDGET_MS } from "./helpers/compute-harness";
import {
  CALLBACK_SECRET,
  type LifecycleFixture,
  RUNTIME_IMAGE,
  RUNTIME_IMAGE_DIGEST,
  reread,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import {
  fixtureRecipe,
  fundPipelines,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import { makeRoutesApp } from "./helpers/compute-routes-app";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "./helpers/github-compare-standin";
import { logged } from "./helpers/logs";
import { startS3ManifestStandin } from "./helpers/s3-manifest-standin";
import {
  SIGNAL_NEUTRAL_DELTA_CASES,
  seedSignalNeutralDelta,
} from "./helpers/serving-index-fixture";

let fx: LifecycleFixture;
let github: GithubCompareStandin;
const handle = makeRoutesApp();
const seams = globalThis as { NEMAR_GITHUB_API_URL?: string; NEMAR_ZARR_INDEX_BASE?: string };
const previousSeams = { github: seams.NEMAR_GITHUB_API_URL, index: seams.NEMAR_ZARR_INDEX_BASE };

beforeAll(async () => {
  fx = await startLifecycleFixture();
  github = startGithubCompareStandin();
  seams.NEMAR_GITHUB_API_URL = github.url;
  seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
}, 120_000);

beforeEach(async () => {
  github.reset();
  __resetInstallationTokenCacheForTests();
  await fx.reset();
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previousSeams.github;
  seams.NEMAR_ZARR_INDEX_BASE = previousSeams.index;
  await fx?.dispose();
}, 30_000);

/** `development`: the index seam is honored and GitHub is read without the App only outside production. */
const devEnv = (over: Partial<Bindings> = {}): Bindings =>
  fx.env({ ENVIRONMENT: "development", ...over });

const T = "0123456789abcdef0123456789abcdef01234567";
const S = "89abcdef0123456789abcdef0123456789abcdef";
const ID = "nm000104";

/** The dataset's row as the caller loaded it. */
const at = (dataset_id: string, storage_location = "public") => ({ dataset_id, storage_location });
const TAG = "v1.0.0";
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** An index as the converter writes it, as TEXT: the digest is over these exact bytes. */
/** A store as the converter lists it, with one EEG group; `over` replaces members of the group. */
const storeOf = (over: Record<string, unknown> = {}) => ({
  path: "sub-01/eeg/sub-01_task-rest_eeg.set",
  zarr: "sub-01/eeg/sub-01_task-rest_eeg.zarr",
  groups: [
    { name: "eeg_250hz", modality: "EEG", rate: 250, n_channels: 64, n_samples: 75000, ...over },
  ],
});

/** An index document as the converter writes it; `over` replaces top-level members. */
const indexDoc = (commit: unknown, over: Record<string, unknown> = {}) => ({
  format_version: 3,
  dataset_id: ID,
  source_commit: commit,
  store_count: 1,
  stores: [storeOf()],
  ...over,
});

/** The index as TEXT: the digest is over these exact bytes. */
const indexText = (commit: unknown, over: Record<string, unknown> = {}) =>
  `${JSON.stringify(indexDoc(commit, over), null, 2)}\n`;

async function servingCopies(): Promise<string[]> {
  const listed = await fx.harness.records.list({ prefix: "serving-index/" });
  return listed.objects.map((o) => o.key);
}

const compareRequests = () => github.log.filter((r) => r.path.includes("/compare/"));

// --- (a) and (b): the commit must match exactly --------------------------------------------------------

describe("the index is staged only when it was built from the tag's own commit", () => {
  test("an index of the tag's commit is kept byte for byte under its SHA-256, with its size", async () => {
    const text = indexText(T);
    github.tag(ID, TAG, T);
    github.index(ID, text);
    const staged = await stageServingIndex(devEnv(), at(ID), T);
    const bytes = new TextEncoder().encode(text);
    expect(staged).toEqual({ staged: true, sha256: sha(bytes), size: bytes.length });
    const kept = await fx.harness.records.get(servingIndexKey(sha(bytes)));
    expect(new Uint8Array(await (kept as R2ObjectBody).arrayBuffer())).toEqual(bytes);
    // Staging is handed the tag's commit and asks GitHub nothing: no tag, no compare.
    expect(github.log.filter((r) => r.path.startsWith("/repos/"))).toEqual([]);
    expect(compareRequests()).toEqual([]);
  });

  test("an index of another commit that GitHub does not show on the tag's line is index_diverged, and nothing is kept (MUTATION: accept any commit)", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({
      staged: false,
      reason: "index_diverged",
    });
    expect(await servingCopies()).toEqual([]);
  });

  test("an index ahead of the tag by NEMAR-owned metadata only is staged, with what was admitted, from one compare (ADR 0144; MUTATION: refuse every other commit)", async () => {
    const text = indexText(S);
    github.tag(ID, TAG, T);
    github.index(ID, text);
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      ahead_by: 1,
      files: [{ filename: ".nemar/zarr.json", status: "modified" }],
    });
    const bytes = new TextEncoder().encode(text);
    expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({
      staged: true,
      sha256: sha(bytes),
      size: bytes.length,
      ahead: { tagCommit: T, indexCommit: S, deltaPaths: [".nemar/zarr.json"] },
    });
    expect(compareRequests().map((r) => r.path)).toEqual([
      `/repos/nemarDatasets/${ID}/compare/${T}...${S}`,
    ]);
    expect(await servingCopies()).toEqual([servingIndexKey(sha(bytes))]);
  });
});

// --- (c): every other failure is a word ------------------------------------------------------------------

describe("anything else stages nothing, with a word, and never throws", () => {
  const cases: Array<[string, () => void, string]> = [
    ["no index", () => github.tag(ID, TAG, T), "no_index"],
    [
      "an index the copy cannot serve",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, { http: 500 });
      },
      "index_unreadable",
    ],
    [
      "an index that is not JSON",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, "{not json");
      },
      "index_unusable",
    ],
    [
      "an index that is a JSON array",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, "[]");
      },
      "index_unusable",
    ],
    [
      "an index without a commit",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, indexText(null));
      },
      "index_commit_unusable",
    ],
    [
      "an index with an abbreviated commit",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, indexText(T.slice(0, 12)));
      },
      "index_commit_unusable",
    ],
  ];
  for (const [label, arrange, reason] of cases) {
    test(`${label}: ${reason}`, async () => {
      arrange();
      expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({ staged: false, reason });
      expect(await servingCopies()).toEqual([]);
    });
  }

  test("an index over the recipe's 64 MiB is not read past its bound (MUTATION: drop the bound)", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, { stream: " ".repeat(COMPUTE_SERVING_INDEX_MAX_BYTES + 1) });
    expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({
      staged: false,
      reason: "index_too_large",
    });
  });

  test("a key that holds other bytes is never overwritten, and nothing is staged (MUTATION: keep whatever is there)", async () => {
    const text = indexText(T);
    github.tag(ID, TAG, T);
    github.index(ID, text);
    await fx.harness.records.put(servingIndexKey(sha(text)), "other bytes");
    let staged: unknown;
    const lines = await logged(async () => {
      staged = await stageServingIndex(devEnv(), at(ID), T);
    });
    expect(staged).toEqual({ staged: false, reason: "index_not_stored" });
    // Its own line, with the digest, never the generic one (MUTATION: share the put failure's line).
    expect(lines.filter((l) => l.startsWith("[serving-index]"))).toEqual([
      `[serving-index] copy_conflict sha256=${sha(text)}`,
    ]);
    const kept = await fx.harness.records.get(servingIndexKey(sha(text)));
    expect(await (kept as R2ObjectBody).text()).toBe("other bytes");
  });

  test("a copy already kept with the same bytes is staged again, as one object", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const first = await stageServingIndex(devEnv(), at(ID), T);
    const second = await stageServingIndex(devEnv(), at(ID), T);
    expect(second).toEqual(first);
    expect(await servingCopies()).toHaveLength(1);
  });

  test("with no records bucket nothing is staged", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const env = devEnv();
    let staged: unknown;
    const lines = await logged(async () => {
      staged = await stageServingIndex(
        { ...env, COMPUTE_RECORDS: undefined } as unknown as Bindings,
        at(ID),
        T,
      );
    });
    expect(staged).toEqual({ staged: false, reason: "index_not_stored" });
    // The store's throw is logged by the error's class name alone (MUTATION: log the conflict line).
    expect(lines.filter((l) => l.startsWith("[serving-index]"))).toEqual([
      "[serving-index] copy_put_failed error=Error",
    ]);
  });

  test("a store that throws mid-put is logged by its class name", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const env = devEnv();
    const records = env.COMPUTE_RECORDS as R2Bucket;
    const broken = {
      head: (key: string) => records.head(key),
      get: (key: string) => records.get(key),
      put: () => {
        throw new TypeError("the bucket refused");
      },
    } as unknown as R2Bucket;
    let staged: unknown;
    const lines = await logged(async () => {
      staged = await stageServingIndex({ ...env, COMPUTE_RECORDS: broken }, at(ID), T);
    });
    expect(staged).toEqual({ staged: false, reason: "index_not_stored" });
    expect(lines.filter((l) => l.startsWith("[serving-index]"))).toEqual([
      "[serving-index] copy_put_failed error=TypeError",
    ]);
  });
});

// --- (c2): an index the recipe would refuse is never staged -------------------------------------------------

describe("an index the recipe cannot use is index_unusable, and the run goes ahead without it at once", () => {
  const bad: Array<[string, string]> = [
    ["a byte order mark", `\ufeff${indexText(T)}`],
    [
      "a repeated member name",
      indexText(T).replace('"format_version": 3,', '"format_version": 3,\n  "store_count": 2,'),
    ],
    ["no list of stores", indexText(T, { stores: {} })],
    ["a store count that is not whole", indexText(T, { store_count: 1.5 })],
    ["a store count below zero", indexText(T, { store_count: -1 })],
    ["a store that is not an object", indexText(T, { stores: ["x"] })],
    ["an absolute store path", indexText(T, { stores: [{ ...storeOf(), path: "/sub-01/x.set" }] })],
    [
      "a store path with a dot segment",
      indexText(T, { stores: [{ ...storeOf(), zarr: "sub-01/.partial/x.zarr" }] }),
    ],
    [
      "a store path with a query character",
      indexText(T, { stores: [{ ...storeOf(), path: "sub-01/x?.set" }] }),
    ],
    ["a store with no list of groups", indexText(T, { stores: [{ ...storeOf(), groups: null }] })],
    ["a group with no name", indexText(T, { stores: [storeOf({ name: "" })] })],
    [
      "a group name with a control character",
      indexText(T, { stores: [storeOf({ name: "eeg\u0001" })] }),
    ],
    ["a group with no modality", indexText(T, { stores: [storeOf({ modality: null })] })],
    ["a rate of zero", indexText(T, { stores: [storeOf({ rate: 0 })] })],
    ["a rate that is text", indexText(T, { stores: [storeOf({ rate: "250" })] })],
    ["a rate that is a boolean", indexText(T, { stores: [storeOf({ rate: true })] })],
    ["a fractional channel count", indexText(T, { stores: [storeOf({ n_channels: 1.5 })] })],
    ["too many channels", indexText(T, { stores: [storeOf({ n_channels: 100_001 })] })],
    ["a negative sample count", indexText(T, { stores: [storeOf({ n_samples: -1 })] })],
    ["too many samples", indexText(T, { stores: [storeOf({ n_samples: 10 ** 11 + 1 })] })],
  ];
  for (const [label, text] of bad) {
    test(`${label}: index_unusable, nothing kept, and no deferral`, async () => {
      github.tag(ID, TAG, T);
      github.index(ID, text);
      expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({
        staged: false,
        reason: "index_unusable",
      });
      expect(await servingCopies()).toEqual([]);
      expect(isServingIndexFault("index_unusable")).toBe(false);
    });
  }

  test("the edges the recipe accepts are staged: zero stores, zero channels and samples, the largest counts", async () => {
    for (const over of [
      { stores: [], store_count: 0 },
      { stores: [storeOf({ n_channels: 0, n_samples: 0 })] },
      { stores: [storeOf({ n_channels: 100_000, n_samples: 10 ** 11, rate: 0.5 })] },
      { stores: [{ ...storeOf(), groups: [] }] },
    ]) {
      github.reset();
      github.tag(ID, TAG, T);
      github.index(ID, indexText(T, over));
      expect((await stageServingIndex(devEnv(), at(ID), T)).staged, JSON.stringify(over)).toBe(
        true,
      );
    }
  });
});

// --- (c3): a fault defers the run, for at most 24 hours ------------------------------------------------------

describe("a fault defers the run; after 24 hours, or for an absent index, it runs without one", () => {
  const run = (env: Bindings) => servingIndexForRun(env, ica, "bids", at(ID), TAG, T);
  const deferredStamps = async (env: Bindings) =>
    (
      await env.DB.prepare(
        "SELECT id, state, refusal_code, job_id FROM compute_pipeline_stamps WHERE dataset_id = ?1 ORDER BY id",
      )
        .bind(ID)
        .all<{ id: number; state: string; refusal_code: string | null; job_id: string | null }>()
    ).results;
  const backdate = (env: Bindings, hours: number) =>
    env.DB.prepare(
      `UPDATE compute_pipeline_stamps SET created_at = datetime('now', '-${hours} hours') WHERE dataset_id = ?1`,
    )
      .bind(ID)
      .run();

  for (const [label, arrange, reason] of [
    [
      "the index cannot be read",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, { http: 503 });
      },
      "index_unreadable",
    ],
  ] as Array<[string, () => void, string]>) {
    test(`${label}: deferred, a refused stamp records it, and nothing is dispatched (MUTATION: run on a fault)`, async () => {
      const env = devEnv();
      await seedEegDataset(env, ID);
      arrange();
      const decided = await run(env);
      expect(decided).toMatchObject({ kind: "deferred", reason });
      const stamps = await deferredStamps(env);
      expect(stamps).toEqual([
        {
          id: (decided as { stampId: number }).stampId,
          state: "refused",
          refusal_code: SERVING_INDEX_DEFERRED_WORD,
          job_id: null,
        },
      ]);
      // The next pass defers again, and a refused stamp never blocks the claim of a run.
      expect((await run(env)).kind).toBe("deferred");
      expect(await deferredStamps(env)).toHaveLength(2);
    });
  }

  test("a fault 24 hours after the first deferral runs without the index, recording the fault, and with the tag's commit (MUTATION: defer for ever; measure from the newest deferral)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    expect((await run(env)).kind).toBe("deferred");
    expect((await run(env)).kind).toBe("deferred");
    // The first deferral 25 hours ago and the second an hour ago: the wait is measured from the first.
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET created_at = datetime('now', CASE WHEN id = (SELECT MIN(id) FROM compute_pipeline_stamps) THEN '-25 hours' ELSE '-1 hours' END)",
    ).run();
    expect(await run(env)).toEqual({
      kind: "run",
      servingIndex: { staged: false, reason: "index_unreadable" },
    });
    const spec = icaSpec({ staged: false, reason: "index_unreadable" });
    expect(spec.serving_index).toEqual({ reason: "index_unreadable" });
    expect(spec.args.slice(-2)).toEqual([RECIPE_SOURCE_COMMIT_FLAG, T]);
  });

  test("a deferral of the run's commit in between does not restart the 24 hours (MUTATION: count source_commit_deferred as another kind)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    expect((await run(env)).kind).toBe("deferred");
    // A later pass could not read the tag's commit: the run is deferred for that, by another word.
    github.tag(ID, TAG, { http: 502 });
    expect(await sourceCommitForRun(env, ica, "bids", ID, TAG)).toMatchObject({
      kind: "deferred",
      reason: "github_unreadable",
    });
    // The first deferral, of the index, was 25 hours ago; the commit's deferral an hour ago.
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET created_at = datetime('now', CASE WHEN refusal_code = ?1 THEN '-25 hours' ELSE '-1 hours' END)",
    )
      .bind(SERVING_INDEX_DEFERRED_WORD)
      .run();
    expect(await run(env)).toEqual({
      kind: "run",
      servingIndex: { staged: false, reason: "index_unreadable" },
    });
  });

  test("a fault under 24 hours keeps deferring (MUTATION: end the wait early)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    expect((await run(env)).kind).toBe("deferred");
    await backdate(env, 23);
    expect((await run(env)).kind).toBe("deferred");
  });

  test("an earlier run's deferral never shortens a later run's wait", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    expect((await run(env)).kind).toBe("deferred");
    await backdate(env, 48);
    // That run went ahead and ended: a failed stamp of the same tuple.
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, input, attempt, state, refusal_code)
       VALUES (?1, ?2, ?3, ?4, ?5, 'bids', 99, 'failed', 'job_failed')`,
    )
      .bind(ID, TAG, ica.name, ica.version, ica.engine)
      .run();
    expect((await run(env)).kind).toBe("deferred");
  });

  for (const [label, arrange, reason] of [
    ["no index", () => github.tag(ID, TAG, T), "no_index"],
    [
      "an index of another commit",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, indexText(S));
      },
      "index_diverged",
    ],
    [
      "an index the recipe cannot use",
      () => {
        github.tag(ID, TAG, T);
        github.index(ID, indexText(T, { stores: {} }));
      },
      "index_unusable",
    ],
  ] as Array<[string, () => void, string]>) {
    test(`${label}: runs at once without the index, and no stamp is written (MUTATION: defer every word)`, async () => {
      const env = devEnv();
      await seedEegDataset(env, ID);
      arrange();
      expect(await run(env)).toEqual({
        kind: "run",
        servingIndex: { staged: false, reason },
      });
      expect(await deferredStamps(env)).toEqual([]);
    });
  }

  test("a staged index runs at once", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    expect((await run(env)).kind).toBe("run");
    expect(await deferredStamps(env)).toEqual([]);
  });

  test("a live stamp of the tuple refuses the deferral's claim as live_attempt_exists", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, input, attempt, state)
       VALUES (?1, ?2, ?3, ?4, ?5, 'bids', 1, 'dispatched')`,
    )
      .bind(ID, TAG, ica.name, ica.version, ica.engine)
      .run();
    expect(await run(env)).toEqual({ kind: "live_attempt_exists" });
  });

  test("the dispatch answers a deferral with serving_index_deferred, the word, the stamp and when it runs without the index (MUTATION: dispatch through a deferral)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    const before = Date.now();
    const deferred = await run(env);
    if (deferred.kind !== "deferred") throw new Error("not deferred");
    const refusal = servingIndexRefusal(deferred, ID, TAG);
    expect(refusal).toEqual({
      ok: false,
      code: "serving_index_deferred",
      datasetId: ID,
      version: TAG,
      reason: "index_unreadable",
      stampId: deferred.stampId,
      runsWithoutIndexAfter: deferred.runsWithoutIndexAfter,
    });
    // The first deferral is this one: 24 hours from now.
    const after = Date.parse(deferred.runsWithoutIndexAfter);
    expect(after - before).toBeGreaterThanOrEqual(SERVING_INDEX_DEFER_MINUTES * 60_000 - 1000);
    expect(after - Date.now()).toBeLessThanOrEqual(SERVING_INDEX_DEFER_MINUTES * 60_000);
    // A later deferral names the same time, measured from the first (to the clock's second).
    await backdate(env, 10);
    const again = await run(env);
    if (again.kind !== "deferred") throw new Error("not deferred");
    expect(
      Math.abs(Date.parse(again.runsWithoutIndexAfter) - (after - 10 * 3_600_000)),
    ).toBeLessThan(5_000);
    expect(servingIndexRefusal({ kind: "live_attempt_exists" }, ID, TAG)).toEqual({
      ok: false,
      code: "live_attempt_exists",
      datasetId: ID,
      version: TAG,
    });
    expect(COMPUTE_PIPELINE_REFUSAL_STATUS.serving_index_deferred).toBe(503);
  });

  test("exactly 1,440 minutes after the first deferral the run goes ahead; a minute short it is deferred", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.index(ID, { http: 503 });
    expect((await run(env)).kind).toBe("deferred");
    const setAge = (minutes: number) =>
      env.DB.prepare(
        `UPDATE compute_pipeline_stamps SET created_at = datetime('now', '-${minutes} minutes') WHERE id = (SELECT MIN(id) FROM compute_pipeline_stamps)`,
      ).run();
    await setAge(SERVING_INDEX_DEFER_MINUTES - 1);
    expect((await run(env)).kind).toBe("deferred");
    await setAge(SERVING_INDEX_DEFER_MINUTES);
    expect((await run(env)).kind).toBe("run");
  });

  test("the fault words and the wait are the ruling's", () => {
    expect([...SERVING_INDEX_FAULT_REASONS].sort()).toEqual(
      [
        "github_unreadable",
        "index_not_stored",
        "index_unreadable",
        "no_github_credentials",
        "token_mint_failed",
      ].sort(),
    );
    expect(SERVING_INDEX_DEFER_MINUTES).toBe(24 * 60);
  });
});

describe("signed serving-index reads distinguish refusal from absence", () => {
  const s3Options = {
    bucket: "example-bucket",
    region: "us-east-2",
    accessKeyId: "AKIAEXAMPLE",
    secretAccessKey: "secret",
  };

  for (const [status, stores] of [
    [null, null],
    ["pending", 3],
    ["ready", 0],
    ["ready", 3],
  ] as const) {
    test(`signed S3 refusal defers with zarr_status=${status} and stores=${stores}`, async () => {
      const s3 = startS3ManifestStandin();
      const path = `/${ID}/zarr/index.json`;
      const seam = seams.NEMAR_ZARR_INDEX_BASE;
      seams.NEMAR_ZARR_INDEX_BASE = undefined;
      try {
        const env = devEnv({
          S3_BUCKET: s3Options.bucket,
          AWS_REGION: s3Options.region,
          AWS_ACCESS_KEY_ID: s3Options.accessKeyId,
          AWS_SECRET_ACCESS_KEY: s3Options.secretAccessKey,
          S3_ENDPOINT_URL: s3.url,
        });
        await seedEegDataset(env, ID);
        await env.DB.prepare(
          "UPDATE datasets SET zarr_status = ?1, zarr_store_count = ?2 WHERE dataset_id = ?3",
        )
          .bind(status, stores, ID)
          .run();
        github.tag(ID, TAG, T);
        s3.setFixedStatus(path, 403);
        expect(await servingIndexForRun(env, ica, "bids", at(ID), TAG, T)).toMatchObject({
          kind: "deferred",
          reason: "index_unreadable",
        });
        s3.setFixedStatus(path, null);
        expect(await servingIndexForRun(env, ica, "bids", at(ID), TAG, T)).toEqual({
          kind: "run",
          servingIndex: { staged: false, reason: "no_index" },
        });
        expect(s3.log.map((r) => [r.path, r.signed, r.status])).toEqual([
          [path, true, 403],
          [path, true, 404],
        ]);
      } finally {
        seams.NEMAR_ZARR_INDEX_BASE = seam;
        s3.stop();
      }
    });
  }

  test("the index is read at the root the row records, with no read of D1 (MUTATION: publicStorageRoot)", async () => {
    const s3 = startS3ManifestStandin();
    const seam = seams.NEMAR_ZARR_INDEX_BASE;
    seams.NEMAR_ZARR_INDEX_BASE = undefined;
    try {
      const env = {
        ...devEnv({
          S3_BUCKET: s3Options.bucket,
          AWS_REGION: s3Options.region,
          AWS_ACCESS_KEY_ID: s3Options.accessKeyId,
          AWS_SECRET_ACCESS_KEY: s3Options.secretAccessKey,
          S3_ENDPOINT_URL: s3.url,
        }),
        DB: undefined,
      } as unknown as Bindings;
      const path = `/prepublish/${ID}/zarr/index.json`;
      s3.put(path, indexText(T));
      expect(await stageServingIndex(env, at(ID, "prepublish"), T)).toMatchObject({ staged: true });
      expect(await stageServingIndex(env, at(ID, "promoting"), T)).toMatchObject({ staged: true });
      expect(await stageServingIndex(env, at(ID, "elsewhere"), T)).toEqual({
        staged: false,
        reason: "index_unreadable",
      });
      expect(s3.log.map((r) => [r.method, r.path, r.signed, r.status])).toEqual([
        ["GET", path, true, 200],
        ["GET", path, true, 200],
      ]);
    } finally {
      seams.NEMAR_ZARR_INDEX_BASE = seam;
      s3.stop();
    }
  });

  test("parsed and unread index readers surface signed 403 and return null on 404", async () => {
    const s3 = startS3ManifestStandin();
    const path = `/${ID}/zarr/index.json`;
    const options = { ...s3Options, endpointUrl: s3.url };
    try {
      for (const read of [getZarrIndex, getZarrIndexResponse]) {
        s3.setFixedStatus(path, 403);
        await expect(read(options, publicStorageRoot(ID))).rejects.toThrow("HTTP 403");
        s3.setFixedStatus(path, null);
        expect(await read(options, publicStorageRoot(ID))).toBeNull();
      }
      s3.setFixedStatus(path, 500);
      await expect(getZarrIndexResponse(options, publicStorageRoot(ID))).rejects.toThrow(
        "HTTP 500",
      );
      s3.setFixedStatus(path, null);
      s3.put(path, "{}");
      expect((await getZarrIndexResponse(options, publicStorageRoot(ID)))?.status).toBe(200);
    } finally {
      s3.stop();
    }
  });
});

// --- (c4): every run of the archive is handed its tag's commit, or waits for it (ADR 0143) -------------------------

describe("every run of the archive reads its tag's commit first: a fault defers it for as long as it lasts, an absent tag refuses it", () => {
  const stamps = async (env: Bindings) =>
    (
      await env.DB.prepare(
        "SELECT state, refusal_code, job_id FROM compute_pipeline_stamps WHERE dataset_id = ?1 ORDER BY id",
      )
        .bind(ID)
        .all<{ state: string; refusal_code: string | null; job_id: string | null }>()
    ).results;

  for (const recipe of [ica, floor]) {
    test(`${recipe.name}: the tag's commit, found with or without the tag's leading v, and nothing written`, async () => {
      const env = devEnv();
      await seedEegDataset(env, ID);
      github.tag(ID, "1.0.0", T);
      expect(await sourceCommitForRun(env, recipe, "bids", ID, TAG)).toEqual({
        kind: "commit",
        commit: T,
      });
      expect(await stamps(env)).toEqual([]);
    });
  }

  test("a tag the repository does not have is tag_absent: refused as version_tag_absent with nothing written, and logged (MUTATION: run it without a commit)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    let decided: unknown;
    const lines = await logged(async () => {
      decided = await sourceCommitForRun(env, floor, "bids", ID, TAG);
    });
    expect(decided).toEqual({ kind: "tag_absent" });
    expect(lines).toContain(`[compute-pipeline] version_tag_absent dataset=${ID} version=${TAG}`);
    expect(await stamps(env)).toEqual([]);
    expect(sourceCommitRefusal({ kind: "tag_absent" }, ID, TAG)).toEqual({
      ok: false,
      code: "version_tag_absent",
      datasetId: ID,
      version: TAG,
    });
    expect(COMPUTE_PIPELINE_REFUSAL_STATUS.version_tag_absent).toBe(409);
  });

  for (const [label, env, arrange, reason] of [
    [
      "GitHub cannot answer",
      () => devEnv(),
      () => github.tag(ID, TAG, { http: 502 }),
      "github_unreadable",
    ],
    [
      "production without the GitHub App",
      () => fx.env(),
      () => github.tag(ID, TAG, T),
      "no_github_credentials",
    ],
  ] as Array<[string, () => Bindings, () => void, string]>) {
    test(`${label}: deferred with a refused stamp, and still deferred two days on, never run without its commit (MUTATION: let the deferral run out; run on a fault)`, async () => {
      const on = env();
      await seedEegDataset(on, ID);
      arrange();
      const first = await sourceCommitForRun(on, floor, "bids", ID, TAG);
      expect(first).toMatchObject({ kind: "deferred", reason });
      expect(await stamps(on)).toEqual([
        { state: "refused", refusal_code: SOURCE_COMMIT_DEFERRED_WORD, job_id: null },
      ]);
      await on.DB.prepare(
        "UPDATE compute_pipeline_stamps SET created_at = datetime('now', '-48 hours') WHERE dataset_id = ?1",
      )
        .bind(ID)
        .run();
      expect(await sourceCommitForRun(on, floor, "bids", ID, TAG)).toMatchObject({
        kind: "deferred",
        reason,
      });
      if (first.kind !== "deferred") throw new Error("not deferred");
      expect(sourceCommitRefusal(first, ID, TAG)).toEqual({
        ok: false,
        code: "source_commit_deferred",
        datasetId: ID,
        version: TAG,
        reason,
        stampId: first.stampId,
      });
      expect(COMPUTE_PIPELINE_REFUSAL_STATUS.source_commit_deferred).toBe(503);
    });
  }

  test("production without the GitHub App asks GitHub nothing", async () => {
    const env = fx.env();
    await seedEegDataset(env, ID);
    await sourceCommitForRun(env, floor, "bids", ID, TAG);
    expect(github.log).toEqual([]);
  });

  test("a live stamp of the tuple refuses the deferral's claim as live_attempt_exists", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.tag(ID, TAG, { http: 502 });
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, input, attempt, state)
       VALUES (?1, ?2, ?3, ?4, ?5, 'bids', 1, 'dispatched')`,
    )
      .bind(ID, TAG, floor.name, floor.version, floor.engine)
      .run();
    expect(await sourceCommitForRun(env, floor, "bids", ID, TAG)).toEqual({
      kind: "live_attempt_exists",
    });
  });

  test("through the dispatch, a floor run of the archive is deferred or refused before any job is made (MUTATION: dispatch without reading the commit)", async () => {
    const env = devEnv();
    await seedPipelinesAccount(env);
    await fundPipelines(env);
    await seedEegDataset(env, ID);
    const admin = { kind: "admin", userId: 1 } as const;
    const dispatch = () =>
      dispatchPipelineJob(env, { recipe: "nemar-floor", datasetId: ID, actor: admin });
    github.tag(ID, TAG, { http: 502 });
    expect(await dispatch()).toMatchObject({
      ok: false,
      code: "source_commit_deferred",
      reason: "github_unreadable",
    });
    github.reset();
    expect(await dispatch()).toMatchObject({ ok: false, code: "version_tag_absent", version: TAG });
    const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM compute_jobs").first<{
      n: number;
    }>();
    expect(jobs?.n).toBe(0);
    expect((await stamps(env)).map((s) => [s.state, s.refusal_code])).toEqual([
      ["refused", SOURCE_COMMIT_DEFERRED_WORD],
    ]);
    // And with the tag there, the job is made and handed the commit.
    github.tag(ID, TAG, T);
    const made = await dispatch();
    expect(made).toMatchObject({ ok: true });
  });
});

// --- (d): the job --------------------------------------------------------------------------------------------

const ica = fixtureRecipe("nemar-ica") as NonNullable<ReturnType<typeof fixtureRecipe>>;
const floor = fixtureRecipe("nemar-floor") as NonNullable<ReturnType<typeof fixtureRecipe>>;
const image = { ref: RUNTIME_IMAGE, digest: RUNTIME_IMAGE_DIGEST };
const HEX = "7".repeat(64);
const STAGED = { staged: true as const, sha256: HEX, size: 812 };

function icaSpec(
  servingIndex: Parameters<typeof recipeJobSpec>[1]["servingIndex"],
  sourceCommit: string | undefined = T,
) {
  return recipeJobSpec(ica, {
    datasetId: ID,
    tag: TAG,
    input: "bids",
    image,
    env: { ENVIRONMENT: "development" },
    ...(sourceCommit === undefined ? {} : { sourceCommit }),
    ...(servingIndex === undefined ? {} : { servingIndex }),
  });
}

describe("nemar-ica's archive job names what was staged", () => {
  const base = recipeArguments({ datasetId: ID, tag: TAG, imageDigest: RUNTIME_IMAGE_DIGEST });

  test("a staged index: the arguments hand the run the file and the tag's commit, and the digest is recorded", () => {
    const spec = icaSpec(STAGED);
    expect(spec.args).toEqual([
      ...base,
      RECIPE_SERVING_INDEX_FLAG,
      SERVING_INDEX_CONTAINER_PATH,
      RECIPE_SOURCE_COMMIT_FLAG,
      T,
    ]);
    // `--dataset-id` is there once, from the archive's own arguments.
    expect(spec.args.filter((a) => a === "--dataset-id")).toHaveLength(1);
    expect(spec.serving_index).toEqual({ sha256: HEX, size: 812 });
  });

  test("none staged: the arguments hand the run the tag's commit and no index, and the word is recorded (MUTATION: hand the flag anyway; hand the commit only with a staged index)", () => {
    for (const reason of [
      "source_commit_differs",
      "no_index",
      "index_unusable",
      "index_too_large",
      "index_unreadable",
    ] as const) {
      const spec = icaSpec({ staged: false, reason });
      expect(spec.args).toEqual([...base, RECIPE_SOURCE_COMMIT_FLAG, T]);
      expect(spec.args).not.toContain(RECIPE_SERVING_INDEX_FLAG);
      expect(spec.serving_index).toEqual({ reason });
    }
  });

  test("a run of the archive with no commit, or one that is not a full commit, is a programming error, never a job (ADR 0143)", () => {
    expect(() =>
      recipeJobSpec(ica, {
        datasetId: ID,
        tag: TAG,
        input: "bids",
        image,
        env: { ENVIRONMENT: "development" },
        servingIndex: { staged: false, reason: "no_index" },
      }),
    ).toThrow(RangeError);
    expect(() => icaSpec({ staged: false, reason: "no_index" }, T.slice(0, 12))).toThrow(
      RangeError,
    );
  });

  test("an admitted index is handed with the tag's commit and recorded with both; an admission that does not fit the commit handed is a programming error (ADR 0144)", () => {
    const ahead = { tagCommit: T, indexCommit: S, deltaPaths: [".gitattributes", ".nemar/a.json"] };
    const spec = icaSpec({ ...STAGED, ahead });
    // The exact vector nemar-process#108 reads: the tag's commit, then the index's and every changed path.
    expect(spec.args).toEqual([
      ...base,
      RECIPE_SERVING_INDEX_FLAG,
      SERVING_INDEX_CONTAINER_PATH,
      RECIPE_SOURCE_COMMIT_FLAG,
      T,
      "--serving-index-commit",
      S,
      "--serving-index-delta-path",
      ".gitattributes",
      "--serving-index-delta-path",
      ".nemar/a.json",
    ]);
    // An index of the tag's own commit is attested by nothing (MUTATION: attest every staged index).
    expect(icaSpec(STAGED).args).not.toContain("--serving-index-commit");
    expect(spec.serving_index).toEqual({
      sha256: HEX,
      size: 812,
      ahead_of_tag: { tag_commit: T, index_commit: S, changed_path_count: 2 },
    });
    // Compared with another tag commit than the one handed (MUTATION: drop the check).
    expect(() => icaSpec({ ...STAGED, ahead: { ...ahead, tagCommit: S, indexCommit: T } })).toThrow(
      RangeError,
    );
    // Ahead by nothing: the index's commit is the tag's (MUTATION: drop the check).
    expect(() => icaSpec({ ...STAGED, ahead: { ...ahead, indexCommit: T } })).toThrow(RangeError);
  });

  test("a recipe that keys the index cannot be specified without what was staged", () => {
    expect(() => icaSpec(undefined)).toThrow(RangeError);
  });

  test("the floor's archive job never carries a serving index, whatever it is handed", () => {
    const spec = recipeJobSpec(floor, {
      datasetId: ID,
      tag: TAG,
      input: "bids",
      image,
      env: { ENVIRONMENT: "development" },
      sourceCommit: T,
      servingIndex: STAGED,
    });
    expect(spec.serving_index).toBeUndefined();
    expect(spec.args).not.toContain(RECIPE_SERVING_INDEX_FLAG);
    // It is handed the tag's commit all the same (ADR 0143).
    expect(spec.args.slice(-2)).toEqual([RECIPE_SOURCE_COMMIT_FLAG, T]);
  });
});

// --- (e) and (f): the launch and the route -------------------------------------------------------------------

/** A pipeline job of nemar-ica's archive run, made through the real `createJob`, with the copy kept or not. */
async function icaJob(env: Bindings, staged: Parameters<typeof icaSpec>[0]) {
  const accountId = await seedPipelinesAccount(env);
  await fundPipelines(env, 100_000_000, true);
  const made = await createJob(env, {
    source: "pipeline",
    accountId,
    tapisOwner: PIPELINES_TAPIS_OWNER,
    idempotencyKey: `b2b-${crypto.randomUUID()}`,
    appId: ica.appId,
    appVersion: ica.appVersion,
    spec: icaSpec(staged),
    executor: "tapis",
  });
  if (!made.ok) throw new Error(`no job: ${made.code}`);
  if (!made.recordsWritten) throw new Error("the records did not land");
  return reread(env, made.job.id);
}

async function launchOf(env: Bindings, jobId: string): Promise<Record<string, unknown>> {
  const built = await buildLaunch(env, await reread(env, jobId));
  if (!built.ok) throw new Error(`unbuildable: ${built.why}`);
  const decoded = decodeLaunchSpecEnv(built.launch.launchSpecEnv);
  if (!decoded.ok) throw new Error(decoded.reason);
  return JSON.parse(decoded.text);
}

async function callRoute(env: Bindings, jobId: string, token: string) {
  const res = await handle(
    new Request(`http://api.test/compute/jobs/${jobId}/serving-index`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Compute-Job-Token": token },
    }),
    env,
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, string> };
}

const tokenOf = async (env: Bindings, jobId: string) =>
  signComputeToken(
    "job",
    { jobId, nonce: (await reread(env, jobId)).webhook_nonce as string },
    CALLBACK_SECRET,
  );

/** The `.gitattributes` patch of on007823 between its tag and its index's commit, as GitHub's compare gave it. */
const ON007823_GITATTRIBUTES_PATCH = [
  "@@ -1,15 +1,8 @@",
  " * annex.backend=SHA256E",
  " **/.git* annex.largefiles=nothing",
  "-*.bval annex.largefiles=nothing",
  "-*.bvec annex.largefiles=nothing",
  "-*.json text eol=lf annex.largefiles=largerthan=1mb",
  "-*.tsv text eol=lf annex.largefiles=largerthan=1mb",
  "-phenotype/*.tsv annex.largefiles=anything",
  "-dataset_description.json annex.largefiles=nothing",
  "-datacite.yml annex.largefiles=nothing",
  "-datacite.yaml annex.largefiles=nothing",
  "-.bidsignore annex.largefiles=nothing",
  "-CHANGES text eol=lf annex.largefiles=nothing",
  "-README* text eol=lf annex.largefiles=nothing",
  "-LICENSE* text eol=lf annex.largefiles=nothing",
  "-CITATION.cff text eol=lf annex.largefiles=nothing",
  "+*.json text eol=lf",
  "+*.tsv text eol=lf",
  "+CHANGES text eol=lf",
  "+README* text eol=lf",
].join("\n");

/** on007823's whole `.gitattributes` at its index's commit, as GitHub's contents API gave it. */
const ON007823_GITATTRIBUTES_AT_S = [
  "* annex.backend=SHA256E",
  "**/.git* annex.largefiles=nothing",
  "*.json text eol=lf",
  "*.tsv text eol=lf",
  "CHANGES text eol=lf",
  "README* text eol=lf",
  "LICENSE* text eol=lf",
  "CITATION.cff text eol=lf",
  "",
].join("\n");

/**
 * Files of on007823's tree at its index's commit, as GitHub's recursive listing gave them: of its 1,537 files (none
 * listed truncated), the top level, NEMAR's own and one recording's. Its root `.gitattributes` is its only one.
 */
const ON007823_TREE_AT_S = [
  ".bidsignore",
  ".datalad/config",
  ".gitattributes",
  ".github/workflows/bids-validation.yml",
  ".github/workflows/pr-merge.yml",
  ".github/workflows/version-check.yml",
  ".nemar/availability-report.json",
  ".nemar/metadata.json",
  "CHANGES",
  "README.md",
  "datacite.yml",
  "dataset_description.json",
  "participants.json",
  "participants.tsv",
  "sub-CUCOV001/eeg/sub-CUCOV001_coordsystem.json",
  "sub-CUCOV001/eeg/sub-CUCOV001_electrodes.tsv",
  "sub-CUCOV001/eeg/sub-CUCOV001_task-COVID_channels.tsv",
  "sub-CUCOV001/eeg/sub-CUCOV001_task-COVID_eeg.edf",
  "sub-CUCOV001/eeg/sub-CUCOV001_task-COVID_eeg.json",
  "sub-CUCOV001/eeg/sub-CUCOV001_task-COVID_events.tsv",
];

describe("an index built from another commit than the tag's (on007823 in the local run of 2026-11-27)", () => {
  /** on007823's delta between its tag and its index's commit, as GitHub's compare lists it, patch included. */
  const ON007823_DELTA = [
    { filename: ".gitattributes", status: "modified", patch: ON007823_GITATTRIBUTES_PATCH },
    ...[
      ".github/workflows/bids-validation.yml",
      ".github/workflows/version-check.yml",
      ".nemar/availability-report.json",
      ".nemar/metadata.json",
    ].map((filename) => ({ filename, status: "modified" })),
  ];

  test("ahead by NEMAR's own metadata (on007823's delta): staged, the index's commit recorded as provenance, and the run is still handed the TAG's commit (MUTATION: hand the index's commit)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, { status: "ahead", behind_by: 0, ahead_by: 6, files: ON007823_DELTA });
    // Every `.gitattributes` at S is listed and read whole too (its one): it turns no CR LF conversion on.
    github.tree(ID, S, { paths: ON007823_TREE_AT_S });
    github.contents(ID, S, ".gitattributes", ON007823_GITATTRIBUTES_AT_S);
    const decided = await servingIndexForRun(env, ica, "bids", at(ID), TAG, T);
    if (decided.kind !== "run" || !decided.servingIndex.staged) throw new Error("not staged");
    const spec = icaSpec(decided.servingIndex);
    expect(spec.serving_index).toEqual({
      sha256: decided.servingIndex.sha256,
      size: decided.servingIndex.size,
      ahead_of_tag: { tag_commit: T, index_commit: S, changed_path_count: 5 },
    });
    // The run's identity is the tag's: the data and events the copy was built from are the tag's (ADR 0144). The
    // index's commit and the five paths, in code-unit order, attest it (nemar-process#108).
    expect(spec.args).toEqual([
      ...recipeArguments({ datasetId: ID, tag: TAG, imageDigest: RUNTIME_IMAGE_DIGEST }),
      RECIPE_SERVING_INDEX_FLAG,
      SERVING_INDEX_CONTAINER_PATH,
      RECIPE_SOURCE_COMMIT_FLAG,
      T,
      "--serving-index-commit",
      S,
      ...[
        ".gitattributes",
        ".github/workflows/bids-validation.yml",
        ".github/workflows/version-check.yml",
        ".nemar/availability-report.json",
        ".nemar/metadata.json",
      ].flatMap((path) => ["--serving-index-delta-path", path]),
    ]);
    const job = await icaJob(env, decided.servingIndex);
    const launch = await launchOf(env, job.id);
    // The launch carries the digest and size only: the launcher's schema is closed (ADR 0141 decision 1).
    expect(launch.serving_index).toEqual({
      sha256: decided.servingIndex.sha256,
      size: decided.servingIndex.size,
    });
  });

  test("ahead by a dataset file as well: refused as index_content_changed, and the run is handed the tag's commit and no index (MUTATION: admit any path)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      ahead_by: 7,
      files: [...ON007823_DELTA, { filename: "participants.tsv", status: "modified" }],
    });
    const decided = await servingIndexForRun(env, ica, "bids", at(ID), TAG, T);
    expect(decided).toEqual({
      kind: "run",
      servingIndex: { staged: false, reason: "index_content_changed" },
    });
    if (decided.kind !== "run") throw new Error("not run");
    const job = await icaJob(env, decided.servingIndex);
    const args = (await launchOf(env, job.id)).args as string[];
    expect(args.slice(-2)).toEqual([RECIPE_SOURCE_COMMIT_FLAG, T]);
    expect(args).not.toContain(RECIPE_SERVING_INDEX_FLAG);
    expect(await servingCopies()).toEqual([]);
  });
});

describe("what an index ahead of its tag is admitted for, and the word for what is not (ADR 0144)", () => {
  for (const { files, refused } of SIGNAL_NEUTRAL_DELTA_CASES) {
    const paths = files.flatMap(({ filename, previous_filename }) =>
      previous_filename === undefined ? [filename] : [filename, previous_filename],
    );
    test(`staging ${refused ? "refuses" : "admits"} ${paths.join(", ")}`, async () => {
      github.index(ID, indexText(S));
      seedSignalNeutralDelta(github, ID, T, S, files);
      const staged = await stageServingIndex(devEnv(), at(ID), T);
      if (refused) {
        expect(staged).toEqual({ staged: false, reason: "index_content_changed" });
        expect(await servingCopies()).toEqual([]);
      } else {
        expect(staged).toMatchObject({
          staged: true,
          ahead: { tagCommit: T, indexCommit: S, deltaPaths: [...paths].sort() },
        });
      }
    });
  }

  /** A changed file; a `.gitattributes` one carries an annex-only patch unless a case gives its own. */
  const files = (...names: string[]) =>
    names.map((filename) =>
      filename.split("/").at(-1) === ".gitattributes"
        ? {
            filename,
            status: "modified",
            patch: "@@ -1 +1 @@\n-* annex.largefiles=nothing\n+* annex.backend=SHA256E",
          }
        : { filename, status: "modified" },
    );
  /** A `.gitattributes` change with this patch, alone. */
  const attrs = (patch: unknown) => ({
    status: "ahead",
    behind_by: 0,
    files: [{ filename: ".gitattributes", status: "modified", patch }],
  });
  const cases: Array<[string, unknown, string | number]> = [
    ["only .nemar/", { status: "ahead", behind_by: 0, files: files(".nemar/metadata.json") }, 1],
    [
      ".github/ and a root .gitattributes",
      { status: "ahead", behind_by: 0, files: files(".github/workflows/x.yml", ".gitattributes") },
      2,
    ],
    [
      "nested .gitattributes (DataLad's and a subject's), which NEMAR's annex policy rewrites",
      {
        status: "ahead",
        behind_by: 0,
        files: files(".datalad/.gitattributes", "sub-01/.gitattributes"),
      },
      2,
    ],
    ["commits that change no file", { status: "ahead", behind_by: 0, files: [] }, 0],
    [
      "the tag ahead of the index",
      { status: "behind", behind_by: 2, files: [] },
      "index_behind_tag",
    ],
    ["histories that diverged", { status: "diverged", behind_by: 1, files: [] }, "index_diverged"],
    [
      "ahead but also behind",
      { status: "ahead", behind_by: 1, files: files(".nemar/x.json") },
      "index_diverged",
    ],
    [
      "a BIDS file",
      { status: "ahead", behind_by: 0, files: files(".nemar/x.json", "participants.tsv") },
      "index_content_changed",
    ],
    [
      "a data file",
      { status: "ahead", behind_by: 0, files: files("sub-01/eeg/sub-01_task-rest_eeg.edf") },
      "index_content_changed",
    ],
    [
      "signal-neutral root files and DataLad configuration",
      {
        status: "ahead",
        behind_by: 0,
        files: files(".bidsignore", "README.md", ".datalad/config"),
      },
      3,
    ],
    [
      "a data file renamed into .nemar/",
      {
        status: "ahead",
        behind_by: 0,
        files: [
          {
            filename: ".nemar/old.edf",
            previous_filename: "sub-01/eeg/old.edf",
            status: "renamed",
          },
        ],
      },
      "index_content_changed",
    ],
    [
      "a path that is not a plain path",
      { status: "ahead", behind_by: 0, files: files(".nemar/../participants.tsv") },
      "index_content_changed",
    ],
    [
      "300 files, more than GitHub lists",
      {
        status: "ahead",
        behind_by: 0,
        files: Array.from({ length: 300 }, (_, i) => ({
          filename: `.nemar/f${i}.json`,
          status: "added",
        })),
      },
      "index_delta_unlisted",
    ],
    ["an answer that is not a comparison", { status: "weird" }, "github_unreadable"],
    [
      "status identical, which two different commits never are",
      { status: "identical", behind_by: 0, files: [] },
      "github_unreadable",
    ],
    ["status ahead with no behind_by", { status: "ahead", files: [] }, "github_unreadable"],
    [
      "a file entry that is not an object",
      { status: "ahead", behind_by: 0, files: ["x"] },
      "github_unreadable",
    ],
    [
      "a file entry with no filename",
      { status: "ahead", behind_by: 0, files: [{ status: "added" }] },
      "github_unreadable",
    ],
    [
      "a filename that is not text",
      { status: "ahead", behind_by: 0, files: [{ filename: 7 }] },
      "github_unreadable",
    ],
    [
      "a previous filename that is not text",
      { status: "ahead", behind_by: 0, files: [{ filename: ".nemar/x", previous_filename: 7 }] },
      "github_unreadable",
    ],
    // .gitattributes: admitted only when the edit cannot change the bytes of a checkout (ADR 0144).
    [
      "a .gitattributes edit to annex rules, removing text and eol=lf lines",
      attrs(ON007823_GITATTRIBUTES_PATCH),
      1,
    ],
    [
      "a .gitattributes line that adds eol=crlf",
      attrs("@@ -0,0 +1 @@\n+*.tsv text eol=crlf"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that removes eol=crlf",
      attrs("@@ -1 +0,0 @@\n-*.tsv eol=crlf"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that adds working-tree-encoding",
      attrs("@@ -0,0 +1 @@\n+*.txt working-tree-encoding=UTF-16"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that adds ident",
      attrs("@@ -0,0 +1 @@\n+*.m ident"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that unsets ident",
      attrs("@@ -0,0 +1 @@\n+*.m -ident"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that adds a filter other than git-annex's",
      attrs("@@ -0,0 +1 @@\n+*.edf filter=lfs diff=lfs merge=lfs -text"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that adds git-annex's filter",
      attrs("@@ -0,0 +1 @@\n+* filter=annex"),
      1,
    ],
    [
      "a quoted pattern with a space and a byte-changing attribute",
      attrs('@@ -0,0 +1 @@\n+"a b.txt" eol=crlf'),
      "index_content_changed",
    ],
    ["a comment that names eol=crlf", attrs("@@ -0,0 +1 @@\n+# eol=crlf is not used here"), 1],
    // The allow-list (round 2): an unset or reset eol or text, a macro, and lines that read like file headers.
    [
      "a .gitattributes line that resets eol",
      attrs("@@ -0,0 +1 @@\n+*.tsv !eol"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that unsets eol",
      attrs("@@ -0,0 +1 @@\n+*.tsv -eol"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that unsets text",
      attrs("@@ -0,0 +1 @@\n+*.tsv -text"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that uses a macro",
      attrs("@@ -0,0 +1 @@\n+*.tsv m"),
      "index_content_changed",
    ],
    [
      "a macro used on an added line, defined as eol=crlf on an unchanged one",
      attrs("@@ -1 +1,2 @@\n [attr]m eol=crlf\n+*.tsv m"),
      "index_content_changed",
    ],
    [
      "an added line that starts like a file header",
      attrs("@@ -0,0 +1 @@\n+++x eol=crlf"),
      "index_content_changed",
    ],
    [
      "a removed line that starts like a file header",
      attrs("@@ -1 +0,0 @@\n---y working-tree-encoding=UTF-16"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line with text=auto",
      attrs("@@ -0,0 +1 @@\n+*.tsv text=auto"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line with the legacy crlf",
      attrs("@@ -0,0 +1 @@\n+*.tsv crlf"),
      "index_content_changed",
    ],
    [
      "a .gitattributes line that unsets binary",
      attrs("@@ -0,0 +1 @@\n+*.edf -binary"),
      "index_content_changed",
    ],
    [
      "a removed line that unset text",
      attrs("@@ -1 +0,0 @@\n-*.tsv -text"),
      "index_content_changed",
    ],
    [
      "an added text line beside an unchanged eol=crlf",
      attrs("@@ -1 +1,2 @@\n *.txt eol=crlf\n+*.tsv text"),
      "index_content_changed",
    ],
    ["a .gitattributes line that sets binary", attrs("@@ -0,0 +1 @@\n+*.edf binary"), 1],
    [
      "diff and merge in any form",
      attrs("@@ -0,0 +1 @@\n+*.tsv -diff merge=union !merge diff=tsv"),
      1,
    ],
    [
      "a macro defined with annex rules only",
      attrs("@@ -0,0 +1 @@\n+[attr]nemar annex.largefiles=nothing -annex.numcopies"),
      1,
    ],
    [
      "a .gitattributes edit with no patch (a large or binary diff)",
      attrs(undefined),
      "index_delta_unlisted",
    ],
  ];
  for (const [label, answer, expected] of cases) {
    test(`${label}: ${typeof expected === "number" ? `staged, ${expected} changed paths` : expected}`, async () => {
      github.tag(ID, TAG, T);
      github.index(ID, indexText(S));
      github.compare(ID, T, S, answer as never);
      // Every `.gitattributes` at S is listed and read whole: here the ones the edit leaves, each on007823's own,
      // which is clean, among on007823's other files.
      const kept: string[] = [];
      for (const file of ((answer as { files?: unknown[] }).files ?? []) as Array<{
        filename?: unknown;
        status?: unknown;
      }>) {
        if (
          typeof file?.filename === "string" &&
          file.filename.split("/").at(-1) === ".gitattributes" &&
          file.status !== "removed"
        ) {
          kept.push(file.filename);
          github.contents(ID, S, file.filename, ON007823_GITATTRIBUTES_AT_S);
        }
      }
      github.tree(ID, S, {
        paths: [...ON007823_TREE_AT_S.filter((path) => path !== ".gitattributes"), ...kept],
      });
      const staged = await stageServingIndex(devEnv(), at(ID), T);
      if (typeof expected === "number") {
        expect(staged).toMatchObject({ staged: true, ahead: { tagCommit: T, indexCommit: S } });
        expect(staged.staged && staged.ahead?.deltaPaths).toHaveLength(expected);
      } else {
        expect(staged).toEqual({ staged: false, reason: expected });
        expect(await servingCopies()).toEqual([]);
      }
    });
  }

  test("the changed paths are handed each once, in code-unit order, a renamed file's old name included", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      files: [
        { filename: ".nemar/new.json", previous_filename: ".nemar/old.json", status: "renamed" },
        { filename: ".github/x.yml", status: "modified" },
        { filename: ".nemar/new.json", status: "modified" },
      ],
    } as never);
    const staged = await stageServingIndex(devEnv(), at(ID), T);
    expect(staged.staged && staged.ahead?.deltaPaths).toEqual([
      ".github/x.yml",
      ".nemar/new.json",
      ".nemar/old.json",
    ]);
    // A delta that changes no `.gitattributes` lists no tree and reads no file.
    expect(
      github.log.filter((r) => r.path.includes("/git/trees/") || r.path.includes("/contents/")),
    ).toEqual([]);
  });

  /** `count` changed paths under `.nemar/`, each 512 characters, the longest the rule takes. */
  const longPaths = (count: number) =>
    Array.from({ length: count }, (_, i) => {
      const head = `.nemar/${String(i).padStart(3, "0")}-`;
      return { filename: `${head}${"a".repeat(512 - head.length)}`, status: "added" };
    });

  test("24 changed paths of the longest length fit a job: staged, and the specification builds (MUTATION: lower the bound below the argument budget)", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, { status: "ahead", behind_by: 0, files: longPaths(24) } as never);
    const staged = await stageServingIndex(devEnv(), at(ID), T);
    expect(staged.staged && staged.ahead?.deltaPaths).toHaveLength(24);
    const spec = icaSpec(staged);
    expect(spec.args).toHaveLength(64);
    expect(spec.args.filter((a) => a === "--serving-index-delta-path")).toHaveLength(24);
  });

  test("25 changed paths do not fit: index_delta_unlisted, never a delta cut short (MUTATION: drop the bound)", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, { status: "ahead", behind_by: 0, files: longPaths(25) } as never);
    expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({
      staged: false,
      reason: "index_delta_unlisted",
    });
    expect(await servingCopies()).toEqual([]);
  });

  test("a path with a lone surrogate has no UTF-8 form for the recipe: index_content_changed", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      files: [{ filename: ".nemar/a\ud800.json", status: "added" }],
    } as never);
    expect(await stageServingIndex(devEnv(), at(ID), T)).toEqual({
      staged: false,
      reason: "index_content_changed",
    });
  });

  test("a compare too large to read is index_delta_unlisted, not a fault: the run goes ahead at once without the index (MUTATION: read it as unreadable)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      files: [],
      padding: "x".repeat(8 * 1024 * 1024 + 1),
    } as never);
    expect(await servingIndexForRun(env, ica, "bids", at(ID), TAG, T)).toEqual({
      kind: "run",
      servingIndex: { staged: false, reason: "index_delta_unlisted" },
    });
  });

  test("a compare GitHub cannot answer is a fault: the run is deferred, and nothing is staged blind (MUTATION: stage on an unread compare)", async () => {
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, { http: 502 });
    expect(await stageServingIndex(env, at(ID), T)).toEqual({
      staged: false,
      reason: "github_unreadable",
    });
    expect(await servingIndexForRun(env, ica, "bids", at(ID), TAG, T)).toMatchObject({
      kind: "deferred",
      reason: "github_unreadable",
    });
    expect(await servingCopies()).toEqual([]);
  });

  /** A `.gitattributes` edit to annex rules only, with the file at S answered as `atS`. */
  async function stagedWithFileAtS(atS: string | { http: number } | { body: unknown } | null) {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      files: [
        {
          filename: ".gitattributes",
          status: "modified",
          patch: "@@ -1 +1 @@\n-* annex.largefiles=nothing\n+* annex.backend=SHA256E",
        },
      ],
    } as never);
    github.tree(ID, S, { paths: ON007823_TREE_AT_S });
    if (atS !== null) github.contents(ID, S, ".gitattributes", atS);
    return stageServingIndex(devEnv(), at(ID), T);
  }

  test("an unchanged `* text eol=crlf` far from the hunk, read in the whole file at S, refuses (MUTATION: read the patch alone)", async () => {
    const far = [
      ...Array.from({ length: 40 }, (_, i) => `sub-${i}/** annex.largefiles=nothing`),
      "* text eol=crlf",
      "* annex.backend=SHA256E",
    ].join("\n");
    expect(await stagedWithFileAtS(far)).toEqual({
      staged: false,
      reason: "index_content_changed",
    });
    // A macro definition that turns it on counts too, and so does the legacy crlf.
    expect(await stagedWithFileAtS("[attr]m eol=crlf\n* annex.backend=SHA256E\n")).toEqual({
      staged: false,
      reason: "index_content_changed",
    });
    expect(await stagedWithFileAtS("*.txt crlf\n")).toEqual({
      staged: false,
      reason: "index_content_changed",
    });
    // The file is read at the index's commit, exactly once.
    expect(
      github.log.filter((r) => r.path === `/repos/nemarDatasets/${ID}/contents/.gitattributes`),
    ).toHaveLength(3);
  });

  test("on007823's real file at S admits", async () => {
    expect(await stagedWithFileAtS(ON007823_GITATTRIBUTES_AT_S)).toMatchObject({ staged: true });
  });

  test("a file at S that cannot be read whole defers like the compare, never admits blind (MUTATION: admit on an unread file)", async () => {
    for (const atS of [null, { http: 500 }, { body: { encoding: "none", content: "" } }]) {
      github.reset();
      expect(await stagedWithFileAtS(atS)).toEqual({ staged: false, reason: "github_unreadable" });
    }
    github.reset();
    // Over the read's bound (1 MiB of JSON).
    expect(
      await stagedWithFileAtS({ body: { encoding: "base64", content: "A".repeat(1_100_000) } }),
    ).toEqual({
      staged: false,
      reason: "github_unreadable",
    });
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.reset();
    await stagedWithFileAtS({ http: 502 });
    expect(await servingIndexForRun(env, ica, "bids", at(ID), TAG, T)).toMatchObject({
      kind: "deferred",
      reason: "github_unreadable",
    });
  });

  test("a deleted .gitattributes has nothing to read; a renamed one is read under its new name", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      files: [
        {
          filename: "a/.gitattributes",
          status: "removed",
          patch: "@@ -1 +0,0 @@\n-* annex.largefiles=nothing",
        },
        {
          filename: "c/.gitattributes",
          previous_filename: "b/.gitattributes",
          status: "renamed",
          patch: "@@ -1 +1 @@\n-* annex.largefiles=nothing\n+* annex.backend=SHA256E",
        },
      ],
    } as never);
    github.tree(ID, S, { paths: ["c/.gitattributes", "participants.tsv"] });
    github.contents(ID, S, "c/.gitattributes", "* annex.backend=SHA256E\n");
    expect(await stageServingIndex(devEnv(), at(ID), T)).toMatchObject({ staged: true });
    expect(contentReads()).toEqual(["c/.gitattributes"]);
  });

  /** The files read whole, by path, in order. */
  const contentReads = () =>
    github.log
      .filter((r) => r.path.includes("/contents/"))
      .map((r) => r.path.slice(`/repos/nemarDatasets/${ID}/contents/`.length));

  /**
   * A delta that edits `edited` to add `*.tsv binary` (admitted by its patch), with the tree at S answered as
   * `tree` and each file of `texts` answered at S.
   */
  async function stagedWithTreeAtS(
    tree: { paths: string[]; truncated?: boolean } | { http: number } | { body: unknown },
    texts: Record<string, string>,
    edited = "sub-01/.gitattributes",
  ) {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(S));
    github.compare(ID, T, S, {
      status: "ahead",
      behind_by: 0,
      files: [
        {
          filename: edited,
          status: "modified",
          patch: "@@ -1 +1,2 @@\n * annex.largefiles=nothing\n+*.tsv binary",
        },
      ],
    } as never);
    github.tree(ID, S, tree);
    for (const [path, text] of Object.entries(texts)) github.contents(ID, S, path, text);
    return stageServingIndex(devEnv(), at(ID), T);
  }

  const NESTED_TREE = {
    paths: [
      ".gitattributes",
      "participants.tsv",
      "sub-01/.gitattributes",
      "sub-01/eeg/sub-01_task-x_events.tsv",
    ],
  };
  const NESTED_EDITED = "* annex.largefiles=nothing\n*.tsv binary\n";

  test("an `eol=crlf` in a .gitattributes the delta does not touch refuses an edit elsewhere: a root `* eol=crlf` under a nested `binary`, and a nested one under a root edit (MUTATION: read only the changed files; list the top level only)", async () => {
    // The root file is unchanged; the nested edit takes `*.tsv` out of the CR LF conversion it turns on.
    expect(
      await stagedWithTreeAtS(NESTED_TREE, {
        ".gitattributes": "* eol=crlf\n* annex.backend=SHA256E\n",
        "sub-01/.gitattributes": NESTED_EDITED,
      }),
    ).toEqual({ staged: false, reason: "index_content_changed" });
    expect(await servingCopies()).toEqual([]);
    github.reset();
    // The other way round: the nested file is unchanged, and found only by a recursive listing.
    expect(
      await stagedWithTreeAtS(
        NESTED_TREE,
        { ".gitattributes": NESTED_EDITED, "sub-01/.gitattributes": "*.tsv eol=crlf\n" },
        ".gitattributes",
      ),
    ).toEqual({ staged: false, reason: "index_content_changed" });
  });

  test("with no CR LF rule anywhere the same edit is admitted, from one recursive listing, and each file is read once, the changed one too (MUTATION: read a changed file twice)", async () => {
    expect(
      await stagedWithTreeAtS(NESTED_TREE, {
        ".gitattributes": "* annex.backend=SHA256E\n",
        "sub-01/.gitattributes": NESTED_EDITED,
      }),
    ).toMatchObject({ staged: true, ahead: { deltaPaths: ["sub-01/.gitattributes"] } });
    const listings = github.log.filter((r) => r.path.includes("/git/trees/"));
    expect(listings.map((r) => [r.path, r.query])).toEqual([
      [`/repos/nemarDatasets/${ID}/git/trees/${S}`, "recursive=1"],
    ]);
    expect(contentReads()).toEqual([".gitattributes", "sub-01/.gitattributes"]);
  });

  test("a listing GitHub truncates cannot show every file: index_delta_unlisted, and nothing is read (MUTATION: read what was listed)", async () => {
    expect(
      await stagedWithTreeAtS(
        { ...NESTED_TREE, truncated: true },
        { ".gitattributes": "* annex.backend=SHA256E\n", "sub-01/.gitattributes": NESTED_EDITED },
      ),
    ).toEqual({ staged: false, reason: "index_delta_unlisted" });
    expect(contentReads()).toEqual([]);
    expect(await servingCopies()).toEqual([]);
  });

  test(`${SERVING_INDEX_MAX_GITATTRIBUTES_FILES} .gitattributes files are read; one more is index_delta_unlisted, and none is read (MUTATION: drop the bound)`, async () => {
    const atS = (count: number) => {
      const paths = Array.from(
        { length: count - 1 },
        (_, i) => `d${String(i).padStart(2, "0")}/.gitattributes`,
      );
      return [...paths, "sub-01/.gitattributes"];
    };
    const texts = (paths: string[]) =>
      Object.fromEntries(
        paths.map((path) => [
          path,
          path === "sub-01/.gitattributes" ? NESTED_EDITED : "* annex.backend=SHA256E\n",
        ]),
      );
    const most = atS(SERVING_INDEX_MAX_GITATTRIBUTES_FILES);
    expect(await stagedWithTreeAtS({ paths: most }, texts(most))).toMatchObject({ staged: true });
    expect(contentReads()).toHaveLength(SERVING_INDEX_MAX_GITATTRIBUTES_FILES);
    github.reset();
    const over = atS(SERVING_INDEX_MAX_GITATTRIBUTES_FILES + 1);
    expect(await stagedWithTreeAtS({ paths: over }, texts(over))).toEqual({
      staged: false,
      reason: "index_delta_unlisted",
    });
    expect(contentReads()).toEqual([]);
  });

  test("a listing GitHub cannot answer, or answers in another shape, defers like the compare; one over its bound is index_delta_unlisted (MUTATION: admit on an unread listing)", async () => {
    const clean = {
      ".gitattributes": "* annex.backend=SHA256E\n",
      "sub-01/.gitattributes": NESTED_EDITED,
    };
    const unread: Array<{ http: number } | { body: unknown }> = [
      { http: 404 },
      { http: 500 },
      { body: { tree: [] } },
      { body: { truncated: false } },
      { body: { truncated: false, tree: [{ path: 7, type: "blob" }] } },
    ];
    for (const tree of unread) {
      github.reset();
      expect(await stagedWithTreeAtS(tree, clean)).toEqual({
        staged: false,
        reason: "github_unreadable",
      });
      expect(contentReads()).toEqual([]);
    }
    github.reset();
    expect(
      await stagedWithTreeAtS(
        { body: { truncated: false, tree: [], padding: "x".repeat(8 * 1024 * 1024 + 1) } },
        clean,
      ),
    ).toEqual({ staged: false, reason: "index_delta_unlisted" });
    const env = devEnv();
    await seedEegDataset(env, ID);
    github.reset();
    await stagedWithTreeAtS({ http: 502 }, clean);
    expect(await servingIndexForRun(env, ica, "bids", at(ID), TAG, T)).toMatchObject({
      kind: "deferred",
      reason: "github_unreadable",
    });
    expect(await servingCopies()).toEqual([]);
  });

  test("a changed .gitattributes the listing lacks is still read, never taken as clean (MUTATION: read the listing alone)", async () => {
    const lacking = { paths: ["participants.tsv"] };
    expect(
      await stagedWithTreeAtS(lacking, {
        "sub-01/.gitattributes": `${NESTED_EDITED}*.json eol=crlf\n`,
      }),
    ).toEqual({ staged: false, reason: "index_content_changed" });
    github.reset();
    expect(await stagedWithTreeAtS(lacking, {})).toEqual({
      staged: false,
      reason: "github_unreadable",
    });
  });

  test("an index of the tag's own commit asks no compare and records nothing admitted", async () => {
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const staged = await stageServingIndex(devEnv(), at(ID), T);
    expect(staged.staged && "ahead" in staged).toBe(false);
    expect(compareRequests()).toEqual([]);
    expect(icaSpec(staged).serving_index).not.toHaveProperty("ahead_of_tag");
  });

  test("the path rule requires a plain, admitted path", () => {
    for (const path of [
      ".nemar/a.json",
      ".github/workflows/x.yml",
      ".gitattributes",
      "a/b/.gitattributes",
    ]) {
      expect([path, isNemarOwnedMetadataPath(path)]).toEqual([path, true]);
    }
    for (const path of [
      "participants.tsv",
      "sub-01/eeg/x.json",
      ".nemarx/a",
      ".gitattributes/x",
      "",
      ".nemar//a",
      "./.nemar/a",
      ".nemar/\u0001",
      `.nemar/${"a".repeat(600)}`,
    ]) {
      expect([path, isNemarOwnedMetadataPath(path)]).toEqual([path, false]);
    }
  });
});

describe("the launch specification and the serving index route", () => {
  test("a staged index is in the launch specification, and the route signs exactly that copy for ten minutes", async () => {
    const env = devEnv();
    const text = indexText(T);
    github.tag(ID, TAG, T);
    github.index(ID, text);
    const staged = await stageServingIndex(env, at(ID), T);
    if (!staged.staged) throw new Error(staged.reason);
    const job = await icaJob(env, staged);
    const launch = await launchOf(env, job.id);
    expect(launch.serving_index).toEqual({ sha256: staged.sha256, size: staged.size });
    expect(launch.args as string[]).toContain(SERVING_INDEX_CONTAINER_PATH);
    const reply = await callRoute(env, job.id, await tokenOf(env, job.id));
    expect(reply.status).toBe(200);
    const url = new URL(reply.body.url as string);
    expect(decodeURIComponent(url.pathname)).toBe(
      `/nemar-compute-records/serving-index/${staged.sha256}.json`,
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
    const fetched = new Uint8Array(await (await fetch(reply.body.url as string)).arrayBuffer());
    expect(sha(fetched)).toBe(staged.sha256);
    expect(fetched.length).toBe(staged.size);
  });

  /** The launch built for a job, and the bytes it says it stages. */
  async function stagedOf(env: Bindings, jobId: string) {
    const built = await buildLaunch(env, await reread(env, jobId));
    if (!built.ok) throw new Error(`unbuildable: ${built.why}`);
    const decoded = decodeLaunchSpecEnv(built.launch.launchSpecEnv);
    if (!decoded.ok) throw new Error(decoded.reason);
    const launch = JSON.parse(decoded.text);
    expect(launch.datasets).toHaveLength(1);
    expect(built.launch.stagedBytes).toBe(launchStagedBytes(launch));
    return built.launch.stagedBytes;
  }

  test("the built launch states what it stages: the staged index's size and the dataset selection's cap (card NP4; MUTATION: state 0, or leave out the index)", async () => {
    const env = devEnv();
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const staged = await stageServingIndex(env, at(ID), T);
    if (!staged.staged) throw new Error(staged.reason);
    const job = await icaJob(env, staged);
    expect(await stagedOf(env, job.id)).toBe(staged.size + LAUNCH_DATASET_LIMITS.maxTotalBytes);
  });

  test("a launch with no staged index states the dataset selection's cap alone (card NP4)", async () => {
    const env = devEnv();
    const job = await icaJob(env, { staged: false, reason: "no_index" });
    expect(await stagedOf(env, job.id)).toBe(LAUNCH_DATASET_LIMITS.maxTotalBytes);
  });

  test("none staged: nothing of it is in the launch, and the route gives the door's one refusal (MUTATION: put the word in the launch; sign without a recorded digest)", async () => {
    const env = devEnv();
    const job = await icaJob(env, { staged: false, reason: "no_index" });
    const launch = await launchOf(env, job.id);
    expect("serving_index" in launch).toBe(false);
    const wrong = await callRoute(env, job.id, "0".repeat(64));
    const none = await callRoute(env, job.id, await tokenOf(env, job.id));
    expect([none.status, none.text]).toEqual([wrong.status, wrong.text]);
    expect(none.body.code).toBe("job_not_found");
  });

  test("a recorded digest whose copy is gone, or holds other bytes, gets the same refusal (MUTATION: sign without the head)", async () => {
    const env = devEnv();
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const staged = await stageServingIndex(env, at(ID), T);
    if (!staged.staged) throw new Error(staged.reason);
    const job = await icaJob(env, staged);
    const token = await tokenOf(env, job.id);
    const wrong = await callRoute(env, job.id, "0".repeat(64));
    await fx.harness.records.put(servingIndexKey(staged.sha256), "short");
    const resized = await callRoute(env, job.id, token);
    expect([resized.status, resized.text]).toEqual([wrong.status, wrong.text]);
    await fx.harness.records.delete(servingIndexKey(staged.sha256));
    const gone = await callRoute(env, job.id, token);
    expect([gone.status, gone.text]).toEqual([wrong.status, wrong.text]);
  });

  test("the route reads the RECORDED specification: one whose bytes are not the row's digest names nothing", async () => {
    const env = devEnv();
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const staged = await stageServingIndex(env, at(ID), T);
    if (!staged.staged) throw new Error(staged.reason);
    const job = await icaJob(env, staged);
    const key = `records/${job.id}/spec.json`;
    const recorded = JSON.parse(await ((await fx.harness.records.get(key)) as R2ObjectBody).text());
    await fx.harness.records.put(key, JSON.stringify({ ...recorded, name: "changed" }));
    const reply = await callRoute(env, job.id, await tokenOf(env, job.id));
    expect(reply.body.code).toBe("job_not_found");
  });

  test("a terminal job's token is refused at this route as at the others", async () => {
    const env = devEnv();
    github.tag(ID, TAG, T);
    github.index(ID, indexText(T));
    const staged = await stageServingIndex(env, at(ID), T);
    if (!staged.staged) throw new Error(staged.reason);
    const job = await icaJob(env, staged);
    const token = await tokenOf(env, job.id);
    await env.DB.prepare("UPDATE compute_jobs SET state = 'cancelled' WHERE id = ?1")
      .bind(job.id)
      .run();
    expect((await callRoute(env, job.id, token)).body.code).toBe("job_not_found");
  });
});
