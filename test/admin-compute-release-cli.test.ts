/** CI TIER: integration. Spawns the CLI against real admin routes served on loopback. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "../backend/test/helpers/compute-app";
import {
  COMPUTE_RESET_BUDGET_MS,
  type ComputeHarness,
  startComputeHarness,
} from "../backend/test/helpers/compute-harness";
import {
  fixtureRecipe,
  seedEegDataset,
  seedPipelinesAccount,
} from "../backend/test/helpers/compute-pipeline-fixture";
import { insertJob } from "../backend/test/helpers/compute-user-seed";
import { startGithubCompareStandin } from "../backend/test/helpers/github-compare-standin";
import { CUDA_DIGEST, CUDA_REF } from "../backend/test/helpers/recipe-version-fixture";
import { sizedServingIndex } from "../backend/test/helpers/serving-index-fixture";
import { DEFAULT_COMPUTE_POLICY } from "../shared/contract/compute";
import vectors from "../shared/contract/pipeline-manifest-vectors.v1.json";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  releaseObjectKey,
} from "../shared/contract/pipeline-release";

const root = join(import.meta.dir, "..");
const print = join(import.meta.dir, "fixtures", "pipeline-release", "v0.1.12-cuda.print.txt");
const hex = "a".repeat(64);
const digest = `sha256:${hex}`;
const image = `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`;
const admit = ["admit", "--image", image, "--print", print, "--release", "0.1.12"];
const dryRun = "Nothing was written; --apply writes it.";
const engine = "eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51";
const sif = `sha256:${"b".repeat(64)}`;
const sifRef = `oras://ghcr.io/nemarorg/nemar-python-sif@${sif}`;
const placement =
  "Place this image on every runner host and confirm the runner doctor shows its signature before a canary or a promote (owner step O7).";
let h: ComputeHarness;
let configDir: string;
const handle = makeComputeApp();
const worker = () =>
  h.env({
    ENVIRONMENT: "development",
    COMPUTE_ENABLED: "1",
    COMPUTE_RUNNERS_ENABLED: "1",
    COMPUTE_RUNTIME_IMAGE: CUDA_REF,
  });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => handle(req, worker()),
});

beforeAll(async () => {
  h = await startComputeHarness();
}, 120_000);
afterAll(async () => {
  server.stop(true);
  await h?.dispose();
}, 30_000);
beforeEach(async () => {
  await h.reset();
  await seedComputeUsers(h.db);
  configDir = mkdtempSync(join(tmpdir(), "release-cli-"));
}, COMPUTE_RESET_BUDGET_MS);
afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

async function run(args: string[], who: ComputeWho = "owner", port = server.port) {
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      activeAccount: "release",
      accounts: { release: { apiKey: COMPUTE_KEYS[who] } },
    }),
  );
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", join(root, "src", "index.ts"), "admin", "compute", ...args],
    cwd: root,
    env: {
      NEMAR_CONFIG_DIR: configDir,
      TEST_API_URL: `http://127.0.0.1:${port}`,
      NEMAR_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      TMPDIR: configDir,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("release CLI previews admission and promotion, then reports committed policy versions", async () => {
  const dry = await run(["release", ...admit]);
  expect(dry.exitCode, dry.stderr).toBe(0);
  for (const recipe of ["nemar-floor", "nemar-ica"]) {
    expect(dry.stdout).toContain(`${recipe} 1.0.0-b6 (${engine})`);
  }
  expect(dry.stdout).toContain(dryRun);
  expect(await h.records.head(releaseObjectKey(digest))).toBeNull();

  const created = await run(["release", ...admit, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  expect(created.stdout).toContain(digest);
  expect(created.stdout).toContain("Release object created.");
  const preview = await run(["release", "promote", digest]);
  expect(preview.exitCode, preview.stderr).toBe(0);
  const json = await run(["release", "promote", digest, "--json"]);
  expect(json.exitCode, json.stderr).toBe(0);
  expect(json.stderr).toContain(dryRun);
  const { diff } = JSON.parse(json.stdout);
  const printed = diff.classification.map(
    ({ recipe, change, class: kind }: { recipe: string; change: string; class: string }) =>
      `${recipe}: ${change} changed (${kind})`,
  );
  expect(printed).toContain("nemar-floor: version changed (provider)");
  expect(preview.stdout.split("\n").filter((line) => line.includes(" changed ("))).toEqual(printed);
  expect(preview.stdout).toContain(`${hex}.sif`);
  expect(preview.stdout).toContain(placement);
  expect(preview.stdout).toContain(dryRun);

  const promoted = await run(["release", "promote", digest, "--apply", "--accept"]);
  expect(promoted.exitCode, promoted.stderr).toBe(0);
  expect(promoted.stdout).toContain("Compute policy version 1 set.");

  const oldPolicy = join(configDir, "policy.json");
  const cleared = await run(["release", "clear", "--json"]);
  expect(cleared.exitCode, cleared.stderr).toBe(0);
  writeFileSync(oldPolicy, JSON.stringify(JSON.parse(cleared.stdout).policy));
  const refused = await run(["policy", "set", "--file", oldPolicy]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain(
    "This file changes the pipeline release; move it with nemar admin compute release, and set the policy from a file that carries the current release (nemar admin compute policy show --json).",
  );

  const applied = await run(["release", "clear", "--apply"]);
  expect(applied.exitCode, applied.stderr).toBe(0);
  expect(applied.stdout).toContain("Compute policy version 2 set.");
  const again = await run(["release", "clear", "--apply"]);
  expect(again.exitCode).toBe(1);
  expect(again.stderr).toContain("The policy has no release pointer to clear.");
}, 30_000);

test("release promote prints distinct new and all counts for the Tapis queue and validates its scope", async () => {
  const invalid = await run(["release", "promote", digest, "--recompute", "some"], "owner", 1);
  expect(invalid.exitCode).toBe(1);
  expect(invalid.stdout).toContain("Use --recompute none, new or all.");

  const created = await run(["release", ...admit, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  await seedEegDataset(worker(), "nm040001");
  const floor = fixtureRecipe("nemar-floor");
  if (!floor) throw new Error("Missing the frozen floor recipe");
  h.db.run(
    `INSERT INTO compute_pipeline_stamps
    (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code)
    VALUES ('nm040001', 'v1.0.0', 'nemar-floor', ?, ?, 1, 'failed', 'nothing_to_process')`,
    [floor.version, floor.engine],
  );
  const result = await run(["release", "promote", digest, "--recompute", "all"]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout.split("\n").filter((line) => line.includes("(chosen:"))).toEqual([
    "nemar-floor on bids: none 0, new 0, all 1 (chosen: all)",
    "nemar-ica on bids: none 0, new 1, all 1 (chosen: all)",
  ]);
  expect(result.stdout).toContain(
    "Counts are an upper bound. Dispatch checks repository tags and available queue capacity.",
  );
  const byDefault = await run(["release", "promote", digest]);
  expect(byDefault.exitCode, byDefault.stderr).toBe(0);
  expect(byDefault.stdout.split("\n").filter((line) => line.includes("(chosen:"))).toEqual([
    "nemar-floor on bids: none 0, new 0, all 1 (chosen: new)",
    "nemar-ica on bids: none 0, new 1, all 1 (chosen: new)",
  ]);
  const help = await run(["release", "promote", "--help"]);
  expect(help.exitCode, help.stderr).toBe(0);
  expect(help.stdout.replace(/\s+/g, " ")).toContain(
    "ignoring runs under revoked images), or all (the usual rules for the promoted tuple). Requeueing those runs requires a change to the promoted recipe tuple (recipe version or engine). No scope requeues them after a same-tuple rebuild of a revoked image because the shared tuple filter still excludes them. Bump the recipe version or run the dataset by name.",
  );
  for (const scope of ["none", "all"]) {
    const applied = await run([
      "release",
      "promote",
      digest,
      "--recompute",
      scope,
      "--apply",
      "--accept",
    ]);
    expect(applied.exitCode, applied.stderr).toBe(0);
  }
  const rollback = await run(["release", "rollback"]);
  expect(rollback.exitCode, rollback.stderr).toBe(0);
  expect(rollback.stdout).toContain("Recompute scope: none");
}, 30_000);

test("CLI explains scope none for eligible runs and dry runs", async () => {
  const created = await run(["release", ...admit, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  const promoted = await run([
    "release",
    "promote",
    digest,
    "--recompute",
    "none",
    "--apply",
    "--accept",
  ]);
  expect(promoted.exitCode, promoted.stderr).toBe(0);
  for (const option of [[], ["--dry-run"]]) {
    const result = await run(["pipeline", "run", "nemar-floor", "--eligible", ...option], "admin");
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "The promoted release recomputes nothing (recompute none); run one dataset with --dataset, or promote with another scope.",
    );
  }
}, 30_000);

test("admit refuses terminal escapes in recipe names and verified show prints image placement", async () => {
  const path = join(configDir, "terminal.print.txt");
  const doc = JSON.parse(await Bun.file(print).text());
  for (const entries of [doc.recipes, doc.inputs, doc.checkpoints]) {
    entries["\u001b[31mclean"] = entries["nemar-floor"];
  }
  writeFileSync(path, JSON.stringify(doc));
  const refused = await run(["release", ...admit, "--print", path, "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.trim().split("\n")).toEqual([
    "The image's manifest is invalid.",
    "Field: recipes",
  ]);
  expect(await h.records.head(releaseObjectKey(digest))).toBeNull();

  const admitted = await run(["release", ...admit, "--apply"]);
  expect(admitted.exitCode, admitted.stderr).toBe(0);
  const shown = await run(["release", "show", digest], "admin");
  expect(shown.exitCode, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("nemar-floor 1.0.0-b6");
  expect(shown.stdout).toContain("Verification: verified");
  expect(shown.stdout).not.toContain("[31m");
  expect(shown.stdout).toContain(`${hex}.sif`);
  expect(shown.stdout).toContain(placement);
}, 15_000);

test("release show strips terminal escape sequences from a stored legacy response", async () => {
  const admitted = await run(["release", ...admit, "--apply", "--json"]);
  expect(admitted.exitCode, admitted.stderr).toBe(0);
  const { object } = JSON.parse(admitted.stdout);
  const key = releaseObjectKey(digest);
  await h.records.put(key, JSON.stringify({ ...object, release: "\u001b[31m0.1.12\u001b[0m" }));

  const unreadable = await run(["release", "show", digest], "admin");
  expect(unreadable.exitCode, unreadable.stderr).toBe(0);
  expect(unreadable.stdout).toContain("Verification: unreadable");
  expect(unreadable.stdout).not.toContain("[31m");

  // Exercise the CLI's own boundary with the older, loose response shape and the actual stored bytes.
  const legacy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== `/admin/compute/releases/${encodeURIComponent(digest)}`) {
        return new Response(null, { status: 404 });
      }
      const stored = await h.records.get(key);
      return Response.json({ object: await stored?.json(), verification: "unreadable" });
    },
  });
  try {
    const shown = await run(["release", "show", digest], "admin", legacy.port);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(shown.stdout).toContain(`0.1.12 cuda ${digest}`);
    for (const prefix of ["\u001b", "[31m", "[0m"]) expect(shown.stdout).not.toContain(prefix);
  } finally {
    legacy.stop(true);
  }
}, 15_000);

test("release CLI prints the invalid manifest field on stderr", async () => {
  const path = join(configDir, "invalid.print.txt");
  writeFileSync(
    path,
    JSON.stringify({ ...JSON.parse(await Bun.file(print).text()), flavor: "gpu" }),
  );
  const result = await run(["release", ...admit, "--print", path, "--apply"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("The image's manifest is invalid.");
  expect(result.stderr).toContain("Field: flavor");
});

test("release promote previews a new recipe and its dispatch constraints", async () => {
  const path = join(root, "test", "fixtures", "pipeline-release", "v0.1.12-import-cuda.print.txt");
  const created = await run(["release", ...admit, "--print", path, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  const preview = await run(["release", "promote", digest]);
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(preview.stdout).toContain(
    [
      `nemar-import 1.0.0-b1 (${engine})`,
      "Inputs: bids, zarr",
      "import: load",
      "New recipe: an administrator's run of one named dataset only, never automatic, products private.",
    ].join("\n"),
  );
  expect(preview.stdout).toContain("nemar-import: recipe_added changed (owner)");
  expect(await h.env().DB.prepare("SELECT COUNT(*) AS count FROM compute_policy").first()).toEqual({
    count: 0,
  });
});

test("release candidate previews the new recipe and requires --accept to bind it", async () => {
  const path = join(root, "test", "fixtures", "pipeline-release", "v0.1.12-import-cuda.print.txt");
  const created = await run(["release", ...admit, "--print", path, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  const args = [
    "release",
    "candidate",
    digest,
    "--dataset",
    "nm041001",
    "--recipe",
    "nemar-import",
    "--input",
    "zarr",
  ];
  const preview = await run(args);
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(preview.stdout).toContain(
    "Recipes added: nemar-import. --accept will be required with --apply.",
  );
  const refused = await run([...args, "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("nemar-import: recipe_added (owner)");
  const accepted = await run([...args, "--apply", "--accept"]);
  expect(accepted.exitCode, accepted.stderr).toBe(0);
  expect(accepted.stdout).toContain(`Canary candidate ${digest}`);
}, 15_000);

test("release CLI prints every incompatible release refusal on stderr", async () => {
  const vector = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes");
  if (!vector) throw new Error("two-recipe vector missing");
  const path = join(configDir, "incompatible.json");
  const doc = JSON.parse(vector.text);
  const recipe = {
    ...doc.pipelines[0],
    id: "nemar-x",
    inputs: ["bids"],
    checkpoints: [{ checkpoint: "import", steps: ["load"] }],
  };
  doc.pipelines = [recipe];
  doc.contract = { launch_spec: 4, progress: 2 };
  writeFileSync(path, JSON.stringify(doc));
  const created = await run(["release", ...admit, "--print", path, "--sif", sif, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  const result = await run(["release", "promote", digest, "--apply"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.trim().split("\n")).toEqual([
    "The release is incompatible with the compiled recipe offer.",
    "contract: launch_spec (release)",
    "contract: progress (release)",
    "nemar-floor: pipeline_removed (owner)",
    "nemar-ica: pipeline_removed (owner)",
    "nemar-x: recipe_added (owner)",
  ]);
});

test("admit --sif prints the manifest release and show prints the signed SIF reference", async () => {
  const vector = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes");
  if (!vector) throw new Error("two-recipe vector missing");
  const path = join(configDir, "manifest-v1.json");
  writeFileSync(path, `${vector.text}\n`);
  const result = await run(
    ["release", "admit", "--image", image, "--print", path, "--sif", sif, "--apply"],
    "admin",
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain(`0.1.12 cuda ${digest}`);
  expect(result.stdout).toContain(`nemar-floor 1.0.0-b6 (${engine})`);
  const shown = await run(["release", "show", digest], "admin");
  expect(shown.exitCode, shown.stderr).toBe(0);
  expect(shown.stdout).toContain(sifRef);
  expect(shown.stdout).toContain(`${hex}.sif`);
  const preview = await run(["release", "promote", digest]);
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(preview.stdout).toContain(sifRef);
  expect(preview.stdout).toContain(`${hex}.sif`);
}, 15_000);

test("promote --accept --apply accepts the canary and owner-class changes", async () => {
  const vector = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes");
  if (!vector) throw new Error("two-recipe vector missing");
  const path = join(configDir, "floor-only.json");
  const doc = JSON.parse(vector.text);
  doc.pipelines = doc.pipelines.filter(({ id }: { id: string }) => id !== "nemar-ica");
  writeFileSync(path, JSON.stringify(doc));
  const created = await run([
    "release",
    "admit",
    "--image",
    image,
    "--print",
    path,
    "--sif",
    sif,
    "--apply",
  ]);
  expect(created.exitCode, created.stderr).toBe(0);
  const refused = await run(["release", "promote", digest, "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain(
    "The canary has not passed. Use --accept to promote this release anyway.",
  );
  expect(refused.stderr).toContain("nemar-ica: pipeline_removed (owner)");
  const accepted = await run(["release", "promote", digest, "--accept", "--apply"]);
  expect(accepted.exitCode, accepted.stderr).toBe(0);
  expect(accepted.stdout).toContain("Compute policy version 1 set.");
}, 15_000);

test("release clear in text mode saves only policy JSON to stdout", async () => {
  const created = await run(["release", ...admit, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  const promoted = await run(["release", "promote", digest, "--apply", "--accept"]);
  expect(promoted.exitCode, promoted.stderr).toBe(0);
  const preview = await run(["release", "clear"]);
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout)).toEqual(DEFAULT_COMPUTE_POLICY);
  expect(preview.stderr).toContain("No release pointer.");
  expect(preview.stderr).toContain(dryRun);
  const path = join(configDir, "policy.json");
  writeFileSync(path, preview.stdout);
  const cleared = await run(["release", "clear", "--apply"]);
  expect(cleared.exitCode, cleared.stderr).toBe(0);
  const set = await run(["policy", "set", "--file", path]);
  expect(set.exitCode, set.stderr).toBe(0);
  expect(set.stdout).toContain("version 3");
}, 30_000);

test("canary previews both pairs without writes and show explains a pending promotion", async () => {
  const created = await run(["release", ...admit, "--apply"]);
  expect(created.exitCode, created.stderr).toBe(0);
  const datasets = ["nm000901", "nm000902"];
  const candidateArgs = [
    "release",
    "candidate",
    digest,
    "--dataset",
    ...datasets,
    "--recipe",
    "nemar-floor",
    "--input",
    "zarr",
  ];
  const versions = () => h.db.query("SELECT version FROM compute_policy").all();
  const before = versions();
  const dryCandidate = await run(candidateArgs);
  expect(dryCandidate.exitCode, dryCandidate.stderr).toBe(0);
  expect(dryCandidate.stdout).toContain(dryRun);
  expect(versions()).toEqual(before);
  const bound = await run([...candidateArgs, "--apply"]);
  expect(bound.exitCode, bound.stderr).toBe(0);
  const preview = await run(["release", "canary", digest], "admin");
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(preview.stdout).toContain(`${hex}.sif`);
  expect(preview.stdout).toContain(placement);
  expect(preview.stdout).toContain(dryRun);
  for (const id of datasets) expect(preview.stdout).toContain(`${id} nemar-floor`);
  expect(h.db.query("SELECT id FROM compute_pipeline_stamps").all()).toEqual([]);
  expect(h.db.query("SELECT id FROM compute_jobs").all()).toEqual([]);
  const shown = await run(["release", "show", digest], "admin");
  expect(shown.exitCode, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("Canary: pending");
  for (const id of datasets) expect(shown.stdout).toContain(`${id} nemar-floor no stamp`);
  const refused = await run(["release", "promote", digest, "--apply"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain(
    "The canary has not passed. Use --accept to promote this release anyway.",
  );
  expect(versions()).toEqual([{ version: 1 }]);

  const listed = await run(["release", "list"], "admin");
  expect(listed.exitCode, listed.stderr).toBe(0);
  expect(listed.stdout.split("\n").find((line) => line.startsWith(digest))).toMatch(/ pending$/);

  const commit = "0123456789abcdef0123456789abcdef01234567";
  const seams = globalThis as { NEMAR_GITHUB_API_URL?: string; NEMAR_ZARR_INDEX_BASE?: string };
  const previous = { github: seams.NEMAR_GITHUB_API_URL, index: seams.NEMAR_ZARR_INDEX_BASE };
  const github = startGithubCompareStandin();
  seams.NEMAR_GITHUB_API_URL = github.url;
  seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
  try {
    await seedPipelinesAccount(worker());
    for (const id of datasets) {
      await seedEegDataset(worker(), id);
      github.tag(id, "v1.0.0", commit);
      github.index(id, sizedServingIndex(commit));
      h.db.run(
        "UPDATE datasets SET zarr_source_commit = ?, zarr_status = 'ready', zarr_store_count = 3 WHERE dataset_id = ?",
        [commit, id],
      );
    }
    h.db.run(`CREATE TEMP TRIGGER fail_canary_stamp BEFORE INSERT ON compute_pipeline_stamps
      BEGIN SELECT RAISE(ABORT, 'canary stamp write failed'); END`);
    const appliedArgs = ["release", "canary", digest, "--apply"];
    const stopped = await run([...appliedArgs, "--json"], "admin");
    expect(stopped.exitCode, stopped.stderr).toBe(1);
    expect(JSON.parse(stopped.stdout)).toMatchObject({
      stopped: true,
      pairs: [
        { dataset_id: datasets[0], result: "run_failed" },
        { dataset_id: datasets[1], result: "not_tried" },
      ],
    });
    const text = await run(appliedArgs, "admin");
    expect(text.exitCode, text.stderr).toBe(1);
    expect(text.stdout).toContain(`${datasets[0]} nemar-floor run_failed`);
    expect(text.stdout).toContain(`${datasets[1]} nemar-floor not_tried`);
    h.db.run("DROP TRIGGER fail_canary_stamp");

    const applied = await run(["release", "canary", digest, "--apply", "--json"], "admin");
    expect(applied.exitCode, applied.stderr).toBe(0);
    const { pairs } = JSON.parse(applied.stdout);
    expect(pairs).toMatchObject(
      datasets.map((dataset_id) => ({
        dataset_id,
        result: "waiting_for_runner",
        job_id: expect.any(String),
      })),
    );
    expect(h.db.query("SELECT image_digest FROM compute_jobs").all()).toEqual([
      { image_digest: digest },
      { image_digest: digest },
    ]);
  } finally {
    github.stop();
    seams.NEMAR_GITHUB_API_URL = previous.github;
    seams.NEMAR_ZARR_INDEX_BASE = previous.index;
  }
}, 30_000);

test("CLI revocation previews, applies, explains a refused pipeline run and counts waiting jobs", async () => {
  const owner = h.db.query<{ id: number }, []>("SELECT id FROM users WHERE role = 'owner'").get();
  if (!owner) throw new Error("missing fixture owner");
  const waiting = insertJob(h.db, { state: "created", source: "pipeline", account_id: owner.id });
  h.db.run("UPDATE compute_jobs SET image_digest = ? WHERE id = ?", [CUDA_DIGEST, waiting]);
  const preview = await run(["release", "revoke", CUDA_DIGEST, "--json"]);
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({
    dry_run: true,
    policy: { pipelines: { revoked: [CUDA_DIGEST] } },
  });
  expect(h.db.query("SELECT version FROM compute_policy").all()).toEqual([]);
  const revoked = await run(["release", "revoke", CUDA_DIGEST, "--apply"]);
  expect(revoked.exitCode, revoked.stderr).toBe(0);
  const refused = await run(
    ["pipeline", "run", "nemar-floor", "--dataset", "nm000901", "--executor", "runner"],
    "admin",
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.stdout).toContain("This image digest is revoked. (release_revoked)");
  const clear = await run(["release", "clear", "--apply"]);
  expect(clear.exitCode).toBe(1);
  expect(clear.stderr).toContain("Waiting jobs of revoked images: 1.");
}, 30_000);
