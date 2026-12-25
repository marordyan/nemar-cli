/** CI TIER: unit-pure. Local migrated Miniflare D1 and R2 with loopback stand-ins. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type ComputeRecipe, NOTHING_TO_PROCESS_WORD } from "../../shared/compute-recipes";
import type { PipelineRecompute } from "../../shared/contract/compute";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  parseManifestV0,
} from "../../shared/contract/pipeline-release";
import {
  MAX_FAILED_ATTEMPTS,
  PIPELINE_CANDIDATES_SQL,
  PIPELINE_CANDIDATES_SQL_NONPROD,
  PIPELINE_MANIFEST_MAX_ENTRIES,
  RETRY_COOLDOWN_DAYS,
  dispatchEligible,
  dispatchPipelineJob,
  pipelineCandidatesSql,
  pipelineDryRun,
  pipelineRecomputeCountSql,
} from "../src/services/compute-pipeline";
import { runComputePipelineDispatchCron } from "../src/services/compute-pipeline-dispatch";
import { getPolicy } from "../src/services/compute-policy";
import {
  admitRelease,
  clearRelease,
  promoteRelease,
  revokeRelease,
  rollbackRelease,
} from "../src/services/pipeline-release";
import { currentRelease } from "../src/services/pipeline-release-resolve";
import type { Bindings } from "../src/types/bindings";
import {
  type LifecycleFixture,
  RUNTIME_IMAGE_DIGEST,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import {
  fixtureRecipe,
  fundPipelines,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import { fundPlatform, seedUser } from "./helpers/compute-seed";

const [a, b, c, d] = ["nm040001", "nm040002", "nm040003", "nm040004"] as const;
const digest = `sha256:${"a".repeat(64)}`;
const frozen = fixtureRecipe("nemar-floor");
if (!frozen) throw new Error("Missing the frozen floor recipe");
const print = await Bun.file(
  new URL("../../test/fixtures/pipeline-release/engine-unseen.print.txt", import.meta.url),
).text();
const parsed = parseManifestV0(print);
if (!parsed.ok || !parsed.manifest.recipes[frozen.name])
  throw new Error("Missing the release floor recipe");
const offered = { ...frozen, ...parsed.manifest.recipes[frozen.name] };
const queue = { recipe: offered.name, limit: 10 };

let fx: LifecycleFixture;
let env: Bindings;
let owner: number;

beforeEach(async () => {
  fx = await startLifecycleFixture({ withD1: true, githubTags: true });
  const db = fx.harness.d1;
  if (!db) throw new Error("Missing migrated D1");
  env = fx.env({ DB: db, COMPUTE_PIPELINES_DISPATCH_ENABLED: "1" });
  owner = await seedUser(db, { role: "owner" });
  await seedPipelinesAccount(env);
  await fundPipelines(env);
  await fundPlatform(db, "people", 1_000_000_000);
  for (const id of [a, b, c]) await seedEegDataset(env, id, { owner });
  await seedEegDataset(env, d, {
    owner,
    versions: [
      ["1.0.0", "2026-01-01"],
      ["1.1.0", "2026-02-01"],
    ],
  });
  await stamp(a, frozen, "succeeded", null);
  await stamp(c, frozen, "failed", NOTHING_TO_PROCESS_WORD);
  await stamp(d, frozen, "succeeded", null);
  await admitRelease(env, {
    ref: `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`,
    manifestRaw: print,
    release: "9.9.9-test",
    userId: owner,
    apply: true,
  });
}, 120_000);

afterEach(async () => {
  await fx?.dispose();
}, 30_000);

function stamp(
  dataset: string,
  recipe: ComputeRecipe,
  state: "succeeded" | "failed",
  code: string | null,
) {
  return env.DB.prepare(`INSERT INTO compute_pipeline_stamps
    (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code, job_id)
    VALUES (?1, 'v1.0.0', ?2, ?3, ?4, 1, ?5, ?6, ?7)`)
    .bind(
      dataset,
      recipe.name,
      recipe.version,
      recipe.engine,
      state,
      code,
      state === "succeeded" ? "job_000000000000000000000001" : null,
    )
    .run();
}

const promote = (scope?: PipelineRecompute, apply = true) =>
  promoteRelease(env, owner, { cuda: digest, recompute: scope, apply, accept: true });
const actor = () => ({ kind: "admin", userId: owner }) as const;
const pass = (cursor: string | null, limit: number | null) => [
  cursor,
  offered.name,
  offered.version,
  offered.engine,
  limit,
  `-${RETRY_COOLDOWN_DAYS} days`,
  MAX_FAILED_ATTEMPTS,
  "bids",
];

test("new queue and promotion counts seek the existing stamp index", async () => {
  for (const environment of ["production", "test"]) {
    const settings = { ENVIRONMENT: environment };
    for (const [name, sql, params] of [
      ["new", pipelineCandidatesSql(settings, "new"), [...pass("", 25), "[]"]],
      ["count", pipelineRecomputeCountSql(settings), [...pass(null, null), "[]"]],
    ] as const) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...params)
        .all<{ detail: string }>();
      const details = results.map(({ detail }) => detail);
      console.log(`${environment} ${name} query plan:\n${details.join("\n")}`);
      expect(details).toContain(
        "SEARCH r USING INDEX compute_pipeline_stamps_attempt (dataset_id=? AND version=? AND recipe=?)",
      );
      expect(details).toContain(
        "SEARCH j USING INDEX sqlite_autoindex_compute_jobs_1 (id=?) LEFT-JOIN",
      );
      expect(
        details.filter((detail) => /^SCAN (?:r|s|n|f|c|compute_pipeline_stamps)\b/.test(detail)),
      ).toEqual([]);
    }
  }
});

test("promotion previews the Tapis inputs and writes the default scope", async () => {
  const preview = await promote(undefined, false);
  expect(preview.recompute).toEqual({
    chosen: "new",
    upper_bound: true,
    counts: [
      { recipe: "nemar-floor", input: "bids", new: 2, all: 4 },
      { recipe: "nemar-ica", input: "bids", new: 4, all: 4 },
    ],
  });
  expect((await getPolicy(env.DB)).version).toBeNull();
  await promote();
  expect((await getPolicy(env.DB)).policy.pipelines.release?.recompute).toBe("new");
});

test.each([
  ["new", [b, d]],
  ["all", [a, b, c, d]],
] as const)("%s scope previews and dispatches the same datasets", async (scope, ids) => {
  await seedEegDataset(env, "nm040005", {
    owner,
    versions: [
      ["1.0.0", "2026-01-01", PIPELINE_MANIFEST_MAX_ENTRIES],
      ["1.1.0", "2026-02-01", PIPELINE_MANIFEST_MAX_ENTRIES + 1],
    ],
  });
  await seedEegDataset(env, "nm040006", {
    owner,
    versions: [
      ["1.0.0", "2026-01-01"],
      ["1.1x.0", "2026-02-01"],
    ],
  });
  await env.DB.prepare("UPDATE dataset_versions SET total_files = ? WHERE dataset_id = ?")
    .bind(PIPELINE_MANIFEST_MAX_ENTRIES, d)
    .run();
  const preview = await promote(scope, false);
  await promote(scope);
  expect(await pipelineDryRun(env, queue)).toMatchObject({
    recompute: scope,
    would_dispatch: ids.map((id) => ({ dataset_id: id, version: id === d ? "v1.1.0" : "v1.0.0" })),
  });
  const run = await dispatchEligible(env, { ...queue, actor: actor() });
  expect(run.dispatched).toBe(ids.length);
  expect(run.results.map(({ datasetId }) => datasetId)).toEqual(ids);
  expect(
    preview.recompute?.counts.find(
      ({ recipe, input }) => recipe === offered.name && input === "bids",
    )?.[scope],
  ).toBe(run.dispatched);
});

test("new queues successes and nothing_to_process from revoked images again", async () => {
  for (const [datasetId, code] of [
    [b, null],
    [d, NOTHING_TO_PROCESS_WORD],
  ] as const) {
    const result = await dispatchPipelineJob(env, {
      recipe: frozen.name,
      datasetId,
      actor: actor(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.code);
    await env.DB.prepare(
      "UPDATE compute_jobs SET state = 'finished' WHERE id = ? AND image_digest = ?",
    )
      .bind(result.jobId, RUNTIME_IMAGE_DIGEST)
      .run();
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET state = ?, refusal_code = ? WHERE job_id = ?",
    )
      .bind(code === null ? "succeeded" : "failed", code, result.jobId)
      .run();
  }
  expect((await promote("new", false)).recompute?.counts[0]?.new).toBe(0);
  await revokeRelease(env, owner, RUNTIME_IMAGE_DIGEST, { apply: true });
  expect((await promote("new", false)).recompute?.counts[0]?.new).toBe(2);
  await promote("new");
  expect(await pipelineDryRun(env, queue)).toMatchObject({
    would_dispatch: [{ dataset_id: b }, { dataset_id: d }],
  });
  const run = await dispatchEligible(env, { ...queue, actor: actor() });
  expect(run.dispatched).toBe(2);
  expect(run.results.map(({ datasetId }) => datasetId)).toEqual([b, d]);
});

test("none stops the eligible run and daily dispatcher without dispatch writes", async () => {
  await promote("none");
  const counts = () =>
    env.DB.prepare(`SELECT (SELECT COUNT(*) FROM compute_pipeline_stamps) AS stamps,
    (SELECT COUNT(*) FROM compute_jobs) AS jobs, (SELECT COUNT(*) FROM compute_ledger) AS ledger,
    (SELECT COUNT(*) FROM audit_log) AS audit`).first();
  const before = await counts();
  expect(await pipelineDryRun(env, queue)).toMatchObject({
    recompute: "none",
    would_dispatch: [],
    blocked: { code: "recompute_none" },
  });
  expect(await dispatchEligible(env, { ...queue, actor: actor() })).toMatchObject({
    dispatched: 0,
    stoppedBy: "recompute_none",
    room: null,
  });
  expect(await runComputePipelineDispatchCron(env)).toMatchObject({
    outcome: "ran",
    dispatched: 0,
    errors: [],
    recipes: expect.arrayContaining([
      { recipe: offered.name, dispatched: 0, skipped: null, stopped_by: "recompute_none" },
    ]),
  });
  expect(await counts()).toEqual(before);
  expect(fx.tapis.log).toHaveLength(0);
});

test.each(["none", "new"] as const)(
  "a named dispatch claims the release tuple under %s",
  async (scope) => {
    await promote(scope);
    const run = await dispatchPipelineJob(env, {
      recipe: offered.name,
      datasetId: a,
      actor: actor(),
    });
    expect(run).toMatchObject({ ok: true, datasetId: a });
    if (!run.ok) throw new Error(run.code);
    expect(
      await env.DB.prepare(`SELECT j.image_digest, s.recipe_version, s.engine
    FROM compute_jobs j JOIN compute_pipeline_stamps s ON s.job_id = j.id WHERE j.id = ?1`)
        .bind(run.jobId)
        .first(),
    ).toEqual({ image_digest: digest, recipe_version: offered.version, engine: offered.engine });
  },
);

test("promotion counts match the queue to the end, including the retry cooldown", async () => {
  await stamp(b, offered, "failed", "job_failed");
  await stamp(a, offered, "failed", "job_failed");
  await env.DB.prepare(`UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-30 days')
    WHERE dataset_id = ?1 AND engine = ?2`)
    .bind(a, offered.engine)
    .run();
  const preview = await promote(undefined, false);
  const counts = preview.recompute?.counts.find(
    ({ recipe, input }) => recipe === offered.name && input === "bids",
  );
  expect(counts).toBeDefined();
  for (const scope of ["new", "all"] as const) {
    let cursor = "";
    const ids: string[] = [];
    for (;;) {
      const row = await env.DB.prepare(pipelineCandidatesSql(env, scope))
        .bind(...pass(cursor, 1), ...(scope === "new" ? ["[]"] : []))
        .first<{ dataset_id: string }>();
      if (!row) break;
      cursor = row.dataset_id;
      ids.push(cursor);
    }
    expect(ids).toEqual(scope === "new" ? [d] : [a, c, d]);
    expect(counts?.[scope]).toBe(ids.length);
  }
});

test("fallback preserves both base SQL texts and uses the frozen queue after clear", async () => {
  const sha256 = (sql: string) => new Bun.CryptoHasher("sha256").update(sql).digest("hex");
  // Pin each statement including its platform interruption backoff and hold.
  expect(sha256(PIPELINE_CANDIDATES_SQL)).toBe(
    "018c7ae526652b00b423a44d21ac5b1cc6d764e5e697d9fb6cfbd9f89276896a",
  );
  expect(sha256(PIPELINE_CANDIDATES_SQL_NONPROD)).toBe(
    "6c41463a8fb5b792694e267497729b66f968ca0db3badb56d8b42500064f3b94",
  );
  expect(pipelineCandidatesSql(env)).toBe(PIPELINE_CANDIDATES_SQL);
  // The frozen tuple has never run B, but another tuple did. "new" would exclude B.
  await stamp(b, offered, "succeeded", null);
  const before = await pipelineDryRun(env, queue);
  expect(before).toMatchObject({
    recompute: "all",
    would_dispatch: [
      { dataset_id: b, version: "v1.0.0" },
      { dataset_id: d, version: "v1.1.0" },
    ],
  });
  await promote("none");
  await clearRelease(env, owner, { apply: true });
  expect(await pipelineDryRun(env, queue)).toEqual(before);
});

test("scope-only re-promotion rolls back within the same release and missing scope equals new", async () => {
  const original = await promote();
  // Model a policy version from before scope was stored.
  const { policy } = await getPolicy(env.DB);
  await env.DB.prepare(`INSERT INTO compute_policy (policy_json, set_by)
    VALUES (json_remove(?1, '$.pipelines.release.recompute'), ?2)`)
    .bind(JSON.stringify(policy), owner)
    .run();
  expect(await currentRelease(env)).toMatchObject({ kind: "release", recompute: "new" });
  await expect(promote("new")).rejects.toMatchObject({ code: "release_current" });
  const changed = await promote("all");
  expect(changed.pointer).toEqual({ ...original.pointer, recompute: "all" });
  expect(await currentRelease(env)).toMatchObject({ kind: "release", recompute: "all" });
  const { recompute: _scope, ...legacy } = original.pointer ?? {};
  expect((await rollbackRelease(env, owner, {})).pointer).toEqual(legacy);
  await rollbackRelease(env, owner, { apply: true });
  expect(await currentRelease(env)).toMatchObject({ kind: "release", recompute: "new" });
  expect(await pipelineDryRun(env, queue)).toMatchObject({
    recompute: "new",
    would_dispatch: [
      { dataset_id: b, version: "v1.0.0" },
      { dataset_id: d, version: "v1.1.0" },
    ],
  });
});
