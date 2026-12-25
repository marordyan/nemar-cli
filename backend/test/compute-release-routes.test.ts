/** CI TIER: process. Real admin routes over migrated SQLite and Miniflare R2. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { ComputePolicySchema, DEFAULT_COMPUTE_POLICY } from "../../shared/contract/compute";
import {
  PIPELINE_RELEASE_REFUSALS,
  isPipelineReleaseRefusal,
} from "../../shared/contract/compute-admin";
import vectors from "../../shared/contract/pipeline-manifest-vectors.v1.json";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  MANIFEST_V1,
  PIPELINE_RELEASE_PREFIX,
  type PipelineReleaseObject,
  PipelineReleaseObjectSchema,
  releaseObjectKey,
} from "../../shared/contract/pipeline-release";
import {
  POLICY_CURRENT_SQL,
  POLICY_MAX_CHARS,
  getPolicy,
  putPolicy,
} from "../src/services/compute-policy";
import { RELEASE_ERRORS, readReleaseObject } from "../src/services/pipeline-release";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "./helpers/compute-app";
import {
  COMPUTE_RESET_BUDGET_MS,
  type ComputeHarness,
  startComputeHarness,
} from "./helpers/compute-harness";
import { seedEegDataset } from "./helpers/compute-pipeline-fixture";
import { insertJob } from "./helpers/compute-user-seed";
import { interceptingD1 } from "./helpers/d1";

const handle = makeComputeApp();
const a = `sha256:${"a".repeat(64)}`;
const b = `sha256:${"b".repeat(64)}`;
const cpuDigest = `sha256:${"c".repeat(64)}`;
const sif = `sha256:${"d".repeat(64)}`;
const v1Text = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes")?.text ?? "";
const v1Body = { image: `${FIRST_PARTY_IMAGE_REPOSITORY}@${a}`, manifest: v1Text, sif_digest: sif };
const print = (name: string) =>
  Bun.file(
    new URL(`../../test/fixtures/pipeline-release/${name}.print.txt`, import.meta.url),
  ).text();
let h: ComputeHarness;
let ids: Awaited<ReturnType<typeof seedComputeUsers>>;

beforeAll(async () => {
  h = await startComputeHarness();
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 30_000);
beforeEach(async () => {
  await h.reset();
  ids = await seedComputeUsers(h.db);
}, COMPUTE_RESET_BUDGET_MS);

async function call(
  path = "",
  body?: object,
  who: ComputeWho = "owner",
  method?: string,
  DB = h.env().DB,
) {
  const response = await handle(
    new Request(
      `http://api.test/admin/compute/${path.startsWith("/") || path === "" ? `releases${path}` : path}`,
      {
        method: method ?? (body ? "POST" : "GET"),
        headers: {
          Authorization: `Bearer ${COMPUTE_KEYS[who]}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    ),
    h.env({ ENVIRONMENT: "test", DB }),
  );
  return { status: response.status, body: await response.json() };
}

/**
 * A release word is answered with the shared table's status and sentence (`owner_only` from the compute gate
 * too). The one other wording is `release_exists` when another account admitted the digest: it names who.
 */
function refuse(result: Awaited<ReturnType<typeof call>>, status: number, code: string) {
  expect([result.status, result.body.code]).toEqual([status, code]);
  if (isPipelineReleaseRefusal(code)) {
    expect(status).toBe(PIPELINE_RELEASE_REFUSALS[code].status);
    const admittedByAnother =
      code === "release_exists" &&
      /^This image digest was admitted by another (owner|user)\.$/.test(String(result.body.error));
    if (!admittedByAnother)
      expect([code, result.body.error]).toEqual([code, PIPELINE_RELEASE_REFUSALS[code].sentence]);
  }
}

test("the release routes' words are the shared release table and the policy's policy_changed", () => {
  expect(Object.keys(RELEASE_ERRORS).sort()).toEqual(
    [...Object.keys(PIPELINE_RELEASE_REFUSALS), "policy_changed"].sort(),
  );
  for (const word of Object.keys(
    PIPELINE_RELEASE_REFUSALS,
  ) as (keyof typeof PIPELINE_RELEASE_REFUSALS)[])
    expect(RELEASE_ERRORS[word]).toBe(PIPELINE_RELEASE_REFUSALS[word]);
});

function versions() {
  return h.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM compute_policy").get()
    ?.count;
}

function current() {
  return getPolicy(h.env().DB);
}

test("admission refuses a third-party v1 provider before applying the first-party name rule", async () => {
  const manifest = JSON.parse(v1Text);
  manifest.provider = "acme";
  for (const pipeline of manifest.pipelines) pipeline.id = pipeline.id.replace(/^nemar-/, "acme-");
  refuse(
    await call("", { ...v1Body, manifest: JSON.stringify(manifest), apply: true }),
    400,
    "provider_not_first_party",
  );
  expect(await h.records.head(releaseObjectKey(a))).toBeNull();
});

function insertPolicy(policy: object) {
  // Model a competing writer or a historical row outside the current write path.
  h.db
    .query("INSERT INTO compute_policy (policy_json, set_by) VALUES (?, ?)")
    .run(JSON.stringify(policy), ids.owner);
}

function policyAudits() {
  return h.db.query("SELECT resource_id FROM audit_log WHERE action = 'compute.policy.set'").all();
}

async function bytes(digest: string) {
  return (await h.records.get(releaseObjectKey(digest)))?.text();
}

async function admit(
  digest = a,
  name = "v0.1.12-cuda",
  release = "0.1.12",
): Promise<PipelineReleaseObject> {
  const result = await call("", {
    image: `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`,
    manifest: await print(name),
    release,
    apply: true,
  });
  expect(result.status).toBe(200);
  return result.body.object;
}

async function promote(cuda = a) {
  const result = await call("/promote", { cuda, apply: true, accept: true });
  expect(result.status).toBe(200);
  return result.body.pointer;
}

test("admit is dry by default, retries identical bytes and refuses a different print", async () => {
  const manifest = await print("v0.1.12-cuda");
  const input = { image: `${FIRST_PARTY_IMAGE_REPOSITORY}@${a}`, manifest, release: "0.1.12" };
  const dry = await call("", input);
  expect(dry.status).toBe(200);
  expect(dry.body).toMatchObject({ dry_run: true, object: { image: { digest: a } } });
  expect((await h.records.list({ prefix: PIPELINE_RELEASE_PREFIX })).objects).toHaveLength(0);

  const applied = await call("", { ...input, apply: true });
  expect(applied.status).toBe(200);
  expect(applied.body).toMatchObject({ dry_run: false, created: true });
  const key = `pipeline-releases/${"a".repeat(64)}.json`;
  const stored = await h.records.get(key);
  const original = `${JSON.stringify(applied.body.object, null, 2)}\n`;
  expect(await stored?.text()).toBe(original);
  expect(stored?.httpMetadata?.contentType).toBe("application/json");

  const retry = await call("", { ...input, apply: true });
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual({ ...applied.body, created: false });
  expect(await bytes(a)).toBe(original);

  const other = await call("", { ...input, manifest: await print("engine-unseen"), apply: true });
  refuse(other, 409, "release_exists");
  expect(await bytes(a)).toBe(original);
  expect(await bytes(a)).toBe(original);
});

test("an identical retry by another owner explains the admission conflict", async () => {
  await admit();
  const original = await bytes(a);
  const retried = await call(
    "",
    {
      image: `${FIRST_PARTY_IMAGE_REPOSITORY}@${a}`,
      manifest: await print("v0.1.12-cuda"),
      release: "0.1.12",
      apply: true,
    },
    "owner2",
  );
  refuse(retried, 409, "release_exists");
  expect(retried.body.error).toContain("admitted by another owner");
  expect(await bytes(a)).toBe(original);
});

test("R2 honors the conditional put and includes custom metadata in release listings", async () => {
  const object = await admit();
  const key = releaseObjectKey(a);
  const original = await bytes(a);
  expect(
    await h.records.put(key, "different bytes", { onlyIf: { etagDoesNotMatch: "*" } }),
  ).toBeNull();
  expect(await bytes(a)).toBe(original);
  const result = await call("", undefined, "admin");
  expect(result.status).toBe(200);
  expect(result.body.releases).toEqual([
    {
      digest: a,
      release: "0.1.12",
      flavor: "cuda",
      admitted_at: object.admitted.at,
      verdict: "no_canary_policy",
    },
  ]);
});

test("admit refuses tagged and non-first-party images and requires an owner for v0", async () => {
  const body = { manifest: await print("v0.1.12-cuda"), release: "0.1.12", apply: true };
  refuse(
    await call("", { ...body, image: `${FIRST_PARTY_IMAGE_REPOSITORY}:0.1.12-cuda@${a}` }),
    400,
    "invalid_image",
  );
  refuse(
    await call("", { ...body, image: `ghcr.io/other/image@${a}` }),
    400,
    "image_not_first_party",
  );
  const input = { ...body, image: `${FIRST_PARTY_IMAGE_REPOSITORY}@${a}` };
  expect((await call("", input, "member")).status).toBe(403);
  refuse(await call("", input, "admin"), 403, "owner_only");
  expect((await h.records.list({ prefix: PIPELINE_RELEASE_PREFIX })).objects).toHaveLength(0);
  await admit();
});

test("an admin admits version 1 and show verifies its manifest and SIF digest", async () => {
  const input = { ...v1Body, admitted_by: "workflow", run_id: 7, apply: true };
  const admission = await call("", input, "admin");
  expect(admission.status).toBe(200);
  expect(admission.body).toMatchObject({
    object: {
      release: "0.1.12",
      flavor: "cuda",
      manifest_format: MANIFEST_V1,
      manifest_text: v1Text,
      sif_digest: sif,
      admitted: { by: "workflow", run_id: 7 },
    },
    created: true,
  });
  expect(JSON.parse((await bytes(a)) ?? "null")).toEqual(admission.body.object);
  const shown = await call(`/${a}`, undefined, "admin");
  expect(shown.status).toBe(200);
  expect(shown.body).toMatchObject({ object: admission.body.object, verification: "verified" });
  expect((await call("", input, "admin")).body).toEqual({ ...admission.body, created: false });
  refuse(await call("", { ...input, run_id: 8 }, "admin"), 409, "release_exists");
  expect(versions()).toBe(0);
});

test("admit checks SIF digests, manifest identity and workflow provenance", async () => {
  refuse(await call("", { ...v1Body, sif_digest: undefined }), 400, "sif_digest_required");
  refuse(await call("", { ...v1Body, sif_digest: "not-a-digest" }), 400, "invalid_sif_digest");
  refuse(await call("", { ...v1Body, release: "0.1.13" }), 400, "release_label_differs");
  refuse(await call("", { ...v1Body, flavor: "cpu" }), 400, "flavor_differs");
  refuse(await call("", { ...v1Body, admitted_by: "workflow" }, "admin"), 400, "invalid_body");
  refuse(await call("", { ...v1Body, run_id: 7 }, "admin"), 400, "invalid_body");
  const legacy = { ...v1Body, manifest: await print("v0.1.12-cuda"), release: "0.1.12" };
  refuse(await call("", legacy), 400, "sif_digest_refused");
  refuse(await call("", { ...legacy, sif_digest: undefined }, "admin"), 403, "owner_only");
});

test("show refuses a version 1 object whose release label differs from its verified print", async () => {
  const admission = await call("", { ...v1Body, apply: true });
  expect(admission.status).toBe(200);
  await h.records.put(
    releaseObjectKey(a),
    JSON.stringify({ ...admission.body.object, release: "0.1.13" }),
  );
  expect((await call(`/${a}`)).body.verification).toBe("unreadable");
});

test("promote refuses an admin at the route and the insert cannot add a policy version", async () => {
  await admit();
  const before = versions();
  const live = await call("/promote", { cuda: a, apply: true }, "admin");
  expect([live.status, live.body.code, versions()]).toEqual([403, "owner_only", before]);
  const dry = await call("/promote", { cuda: a }, "admin");
  expect([dry.status, dry.body.code, live.body.error, versions()]).toEqual([
    403,
    "owner_only",
    "Only an owner can do that.",
    before,
  ]);
});

test("promote refuses missing images, a wrong flavor and mismatched release labels", async () => {
  refuse(await call("/promote", { cuda: a, apply: true }), 404, "release_unknown");
  await admit(cpuDigest, "v0.1.12-cpu", "other-release");
  refuse(await call("/promote", { cuda: cpuDigest, apply: true }), 409, "release_flavor");
  await admit();
  refuse(await call("/promote", { cuda: a, cpu: cpuDigest, apply: true }), 409, "release_mismatch");
  expect(versions()).toBe(0);
});

test("promote refuses a tampered manifest without writing a policy version", async () => {
  const object = await admit();
  const shown = await call(`/${a}`, undefined, "admin");
  expect(shown.status).toBe(200);
  expect(shown.body).toMatchObject({ object, verification: "verified" });
  await h.records.put(
    releaseObjectKey(a),
    JSON.stringify({ ...object, manifest_text: await print("engine-unseen") }),
  );
  refuse(await call("/promote", { cuda: a, apply: true }), 409, "release_tampered");
  expect(versions()).toBe(0);
});

test.each(["cuda", "cpu"] as const)(
  "promote requires owner acceptance to add a release-only %s v1 pipeline",
  async (flavor) => {
    const digest = flavor === "cpu" ? cpuDigest : a;
    if (flavor === "cpu") await admit();
    const doc = JSON.parse(v1Text);
    doc.flavor = flavor;
    doc.pipelines.push({ ...doc.pipelines[0], id: "nemar-x" });
    const image = `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`;
    expect(
      (await call("", { ...v1Body, image, manifest: JSON.stringify(doc), apply: true })).status,
    ).toBe(200);
    const input = { cuda: a, [flavor]: digest, apply: true };
    const result = await call("/promote", input);
    refuse(result, 409, "owner_changes_need_accept");
    expect(
      result.body.changes.filter(({ recipe }: { recipe: string }) => recipe === "nemar-x"),
    ).toEqual([{ recipe: "nemar-x", change: "recipe_added", class: "owner" }]);
    expect(versions()).toBe(0);
    const accepted = await call("/promote", { ...input, accept: true });
    expect(accepted.status).toBe(200);
    expect(accepted.body.pointer.images[flavor].digest).toBe(digest);
    expect(versions()).toBe(1);
  },
);

test.each(["cuda", "cpu"] as const)(
  "promote requires acceptance for removing a %s v1 pipeline",
  async (flavor) => {
    const digest = flavor === "cpu" ? cpuDigest : a;
    if (flavor === "cpu") await admit();
    const doc = JSON.parse(v1Text);
    doc.flavor = flavor;
    doc.pipelines = doc.pipelines.filter(({ id }: { id: string }) => id !== "nemar-ica");
    const image = `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`;
    expect(
      (await call("", { ...v1Body, image, manifest: JSON.stringify(doc), apply: true })).status,
    ).toBe(200);
    const floorDataset = "nm000901";
    await seedEegDataset(h.env(), floorDataset);
    const job = insertJob(h.db, { source: "pipeline", account_id: ids.owner });
    h.db.run("UPDATE compute_jobs SET image_digest = ? WHERE id = ?", [a, job]);
    h.db.run(
      `INSERT INTO compute_pipeline_stamps
      (dataset_id, version, recipe, recipe_version, engine, input, attempt, state, job_id)
      VALUES (?, 'v1.0.0', 'nemar-floor', '1.0.0-b6', 'eegprep', 'zarr', 1, 'succeeded', ?)`,
      [floorDataset, job],
    );
    insertPolicy({
      ...DEFAULT_COMPUTE_POLICY,
      pipelines: {
        ...DEFAULT_COMPUTE_POLICY.pipelines,
        canary: { ...canary, datasets: [floorDataset] },
      },
    });
    const input = { cuda: a, [flavor]: digest, apply: true };
    const result = await call("/promote", input);
    refuse(result, 409, "owner_changes_need_accept");
    expect(result.body.changes).toContainEqual({
      recipe: "nemar-ica",
      change: "pipeline_removed",
      class: "owner",
    });
    expect(versions()).toBe(1);
    const accepted = await call("/promote", { ...input, accept: true });
    expect(accepted.status).toBe(200);
    expect(accepted.body.version).toBe(2);
    expect(versions()).toBe(2);
  },
);

test.each(["original bytes", "repaired digest field"])(
  "promote refuses an object stored under the wrong digest with %s",
  async (variant) => {
    const object = await admit();
    const original = await bytes(a);
    if (original === undefined) throw new Error("admitted object missing");
    const repairDigest = variant === "repaired digest field";
    const misplaced = repairDigest
      ? JSON.stringify({ ...object, image: { ...object.image, digest: b } })
      : original;
    await h.records.put(releaseObjectKey(b), misplaced);
    refuse(
      await call("/promote", { cuda: b, apply: true }),
      409,
      repairDigest ? "release_unreadable" : "release_tampered",
    );
    expect(versions()).toBe(0);
  },
);

test.each([
  ["non-JSON bytes", () => "not JSON"],
  ["a schema-failing object", (o) => JSON.stringify({ ...o, provider: "other" })],
  ["a flavor mismatch", (o) => JSON.stringify({ ...o, flavor: "cpu" })],
  [
    "a non-first-party ref",
    (o) => JSON.stringify({ ...o, image: { ...o.image, ref: `ghcr.io/other/image@${a}` } }),
  ],
  [
    "a ref without a digest",
    (o) =>
      JSON.stringify({
        ...o,
        image: { ...o.image, ref: `${FIRST_PARTY_IMAGE_REPOSITORY}:0.1.12` },
      }),
  ],
] satisfies [string, (object: PipelineReleaseObject) => string][])(
  "promote refuses an unreadable object with %s",
  async (name, corrupt) => {
    const object = await admit();
    const contents = corrupt(object);
    if (name === "a ref without a digest") {
      expect(PipelineReleaseObjectSchema.safeParse(JSON.parse(contents)).success).toBe(false);
    }
    await h.records.put(releaseObjectKey(a), contents);
    refuse(await call("/promote", { cuda: a, apply: true }), 409, "release_unreadable");
    expect(versions()).toBe(0);
  },
);

test("show returns an existing tampered object and its verification word", async () => {
  const object = { ...(await admit()), manifest_sha256: "0".repeat(64) };
  await h.records.put(releaseObjectKey(a), JSON.stringify(object));
  const result = await call(`/${a}`, undefined, "admin");
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ object, verification: "tampered", waiting_revoked_jobs: 0 });
});

test("show returns unreadable for an object without JSON bytes", async () => {
  await h.records.put(releaseObjectKey(a), "not JSON");
  const result = await call(`/${a}`, undefined, "admin");
  expect(result.status).toBe(200);
  expect(result.body).toEqual({
    object: null,
    verification: "unreadable",
    waiting_revoked_jobs: 0,
  });
});

test.each(["absent", "refused"])("an %s object is read again without fresh", async (state) => {
  const digest = `sha256:${(state === "absent" ? "d" : "e").repeat(64)}`;
  const env = h.env();
  if (state === "refused") await h.records.put(releaseObjectKey(digest), "not JSON");
  expect(await readReleaseObject(env, digest)).toEqual(
    state === "absent" ? null : { ok: false, word: "release_unreadable", object: null },
  );
  const object = await admit();
  // Write straight to R2 so no service call can evict the earlier read.
  const fixed = { ...object, image: { ref: `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`, digest } };
  await h.records.put(releaseObjectKey(digest), JSON.stringify(fixed));
  expect(await readReleaseObject(env, digest)).toMatchObject({ ok: true, object: fixed });
});

test("promote, rollback and show identify a missing current release object", async () => {
  await admit();
  await promote();
  await admit(b, "engine-unseen", "9.9.9-test");
  await h.records.delete(releaseObjectKey(a));

  const results = [
    await call("/promote", { cuda: b, apply: true }),
    await call("/rollback", { apply: true }),
    await call(`/${b}`, undefined, "admin"),
  ];
  for (const result of results) {
    refuse(result, 409, "current_release_unreadable");
    expect(result.body.error).toBe(
      "The policy's current release object is missing or altered; run release clear.",
    );
  }
  expect(versions()).toBe(1);
});

test("putPolicy refuses an expected version superseded out of band", async () => {
  insertPolicy(DEFAULT_COMPUTE_POLICY);
  const n = await current();
  insertPolicy(DEFAULT_COMPUTE_POLICY);
  expect((await current()).version).toBe(2);
  const result = await putPolicy(h.env().DB, ids.owner, n.policy, null, undefined, {
    expectedVersion: n.version,
  });
  expect(result).toEqual({ ok: false, code: "policy_changed" });
  expect(versions()).toBe(2);
  expect(policyAudits()).toEqual([]);
});

test("promote refuses a policy version superseded after its read", async () => {
  await admit();
  insertPolicy(DEFAULT_COMPUTE_POLICY);
  let reads = 0;
  const db = interceptingD1(h.env().DB, (sql) => {
    if (sql === POLICY_CURRENT_SQL && ++reads === 2) insertPolicy(DEFAULT_COMPUTE_POLICY);
  });
  const result = await call(
    "/promote",
    { cuda: a, apply: true, accept: true },
    "owner",
    undefined,
    db,
  );
  refuse(result, 409, "policy_changed");
  expect(result.body.error).toBe(
    "The policy changed during this request. Retry with the current policy.",
  );
  expect(versions()).toBe(2);
  expect(policyAudits()).toEqual([]);
});

test("the policy INSERT compare-and-swap refuses a write overtaken before its batch", async () => {
  insertPolicy(DEFAULT_COMPUTE_POLICY);
  const n = await current();
  const db = interceptingD1(
    h.env().DB,
    () => {},
    (statements) => {
      expect(statements[0]?.binds[3]).toBe(n.version);
      insertPolicy(DEFAULT_COMPUTE_POLICY);
    },
  );
  const result = await call("policy", { policy: n.policy }, "owner", "PUT", db);
  refuse(result, 409, "policy_changed");
  expect(result.body.error).toBe(
    "The policy changed during this request. Retry with the current policy.",
  );
  expect(versions()).toBe(2);
  expect(policyAudits()).toEqual([]);
});

test("promote returns the policy issues when the pointer exceeds the policy size cap", async () => {
  await admit();
  const policy = structuredClone(DEFAULT_COMPUTE_POLICY);
  for (let i = 0; ; i++) {
    const client = `release-test-${i}`;
    policy.clients[client] = { maxOpenReservations: 1, maxReservedMilliPerDay: 1 };
    if (JSON.stringify(policy).length <= POLICY_MAX_CHARS) continue;
    delete policy.clients[client];
    break;
  }
  insertPolicy(ComputePolicySchema.parse(policy));
  const result = await call("/promote", { cuda: a, apply: true, accept: true });
  refuse(result, 400, "invalid_policy");
  expect(result.body.issues).toEqual([{ path: "policy", code: "too_large" }]);
  expect(versions()).toBe(1);
  expect(policyAudits()).toEqual([]);
});

test("promote previews the diff and writes only the pointer with one audit event", async () => {
  const original = {
    ...DEFAULT_COMPUTE_POLICY,
    pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, dailyJobCap: 17 },
  };
  expect((await call("policy", { policy: original }, "owner", "PUT")).status).toBe(200);
  const object = await admit();
  const expected = {
    provider: "nemar",
    release: "0.1.12",
    images: { cuda: { digest: a, manifest_sha256: object.manifest_sha256 } },
    recompute: "new",
  };
  const dry = await call("/promote", { cuda: a });
  expect(dry.status).toBe(200);
  expect(dry.body).toMatchObject({ dry_run: true, pointer: expected, diff: { refusals: [] } });
  expect(dry.body.diff.changes).toContainEqual({
    recipe: "nemar-floor",
    fields: expect.arrayContaining(["version"]),
  });
  expect(versions()).toBe(1);
  expect(await promote()).toEqual(expected);
  expect((await current()).policy).toEqual({
    ...original,
    pipelines: { ...original.pipelines, release: expected },
  });
  expect(h.db.query("SELECT note FROM compute_policy WHERE version = 2").get()).toEqual({
    note: "release 0.1.12 promoted; recompute new",
  });
  expect(
    h.db
      .query(
        "SELECT user_id, resource_id FROM audit_log WHERE action = 'compute.policy.set' AND resource_id = '2'",
      )
      .all(),
  ).toEqual([{ user_id: ids.owner, resource_id: "2" }]);
  refuse(await call("/promote", { cuda: a, apply: true }), 409, "release_current");
  expect(versions()).toBe(2);
});

test("promote rejects an invalid scope and records an explicitly selected scope", async () => {
  await admit();
  refuse(
    await call("/promote", { cuda: a, recompute: "some", apply: true }),
    400,
    "invalid_recompute",
  );
  expect(versions()).toBe(0);
  const applied = await call("/promote", { cuda: a, recompute: "none", apply: true, accept: true });
  expect(applied.status).toBe(200);
  expect((await current()).policy.pipelines.release?.recompute).toBe("none");
});

test("promoting an added recipe records the recipe and default scope in the note", async () => {
  await admit(a, "v0.1.12-import-cuda");
  await promote();
  expect(h.db.query("SELECT note FROM compute_policy").get()).toEqual({
    note: "release 0.1.12 promoted; recipes added: nemar-import; recompute new",
  });
});

test.each([false, true])(
  "scope none refuses an eligible route run with dry_run=%s and writes nothing",
  async (dry_run) => {
    await admit();
    const applied = await call("/promote", {
      cuda: a,
      recompute: "none",
      apply: true,
      accept: true,
    });
    expect(applied.status).toBe(200);
    await seedEegDataset(h.env(), "nm040001", { owner: ids.owner });
    const snapshot = () =>
      h.db
        .query(`SELECT (SELECT COUNT(*) FROM compute_policy) AS policy,
      (SELECT COUNT(*) FROM compute_pipeline_stamps) AS stamps,
      (SELECT COUNT(*) FROM compute_jobs) AS jobs,
      (SELECT COUNT(*) FROM compute_ledger) AS ledger,
      (SELECT COUNT(*) FROM audit_log) AS audit`)
        .get();
    const before = snapshot();
    const result = await call(
      "pipeline/run",
      { recipe: "nemar-floor", eligible: true, dry_run },
      "admin",
    );
    expect(result).toEqual({
      status: 409,
      body: {
        code: "recompute_none",
        error:
          "The promoted release recomputes nothing (recompute none); run one dataset with --dataset, or promote with another scope.",
      },
    });
    expect(snapshot()).toEqual(before);
  },
);

test("an unseen engine promotes and rollback restores the newest different pointer", async () => {
  await admit();
  const first = await promote();
  await admit(b, "engine-unseen", "9.9.9-test");
  const second = await promote(b);
  expect(second).toMatchObject({ release: "9.9.9-test", images: { cuda: { digest: b } } });
  expect((await current()).policy.pipelines.release).toEqual(second);

  // A policy-only write repeats B. Rollback must skip both copies.
  expect((await call("policy", { policy: (await current()).policy }, "owner", "PUT")).status).toBe(
    200,
  );
  const dry = await call("/rollback", {});
  expect(dry.body).toMatchObject({ pointer: first, dry_run: true });
  expect(versions()).toBe(3);
  const back = await call("/rollback", { apply: true });
  expect(back.body).toMatchObject({ pointer: first, version: 4 });
  expect((await current()).policy.pipelines.release).toEqual(first);
  const forward = await call("/rollback", { apply: true });
  expect(forward.body).toMatchObject({ pointer: second, version: 5 });
  expect((await current()).policy.pipelines.release).toEqual(second);
});

test.each([false, true])(
  "rollback restores a pointerless policy (prior version stored: %s)",
  async (stored) => {
    refuse(await call("/rollback", { apply: true }), 409, "no_previous_release");
    if (stored) {
      expect(
        (await call("policy", { policy: DEFAULT_COMPUTE_POLICY }, "owner", "PUT")).status,
      ).toBe(200);
    }
    await admit();
    await promote();
    const result = await call("/rollback", { apply: true });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ pointer: null, version: stored ? 3 : 2 });
    expect((await current()).policy).toEqual(DEFAULT_COMPUTE_POLICY);
  },
);

test("history and rollback read an older release with canary and revocation policy", async () => {
  const object = await admit();
  const earlier = {
    provider: "nemar",
    release: object.release,
    images: { cuda: { digest: a, manifest_sha256: object.manifest_sha256 } },
  };
  insertPolicy({
    ...DEFAULT_COMPUTE_POLICY,
    pipelines: {
      ...DEFAULT_COMPUTE_POLICY.pipelines,
      release: earlier,
      canary,
      revoked: [],
    },
  });
  await admit(b, "engine-unseen", "9.9.9-test");
  const latest = await promote(b);
  const listing = await call();
  expect(listing.body.history).toMatchObject([
    { version: 2, pointer: latest },
    { version: 1, pointer: earlier },
  ]);
  const rollback = await call("/rollback", { apply: true });
  expect(rollback.status).toBe(200);
  expect(rollback.body).toMatchObject({ pointer: earlier, version: 3 });
});

test("rollback refuses when all older differing policy rows are unreadable", async () => {
  insertPolicy({ ...DEFAULT_COMPUTE_POLICY, pipelines: { release: "invalid" } });
  const object = await admit();
  const pointer = {
    provider: "nemar",
    release: object.release,
    images: {
      cuda: { digest: a, manifest_sha256: object.manifest_sha256 },
    },
  };
  for (let i = 0; i < 2; i++) {
    insertPolicy({
      ...DEFAULT_COMPUTE_POLICY,
      pipelines: {
        ...DEFAULT_COMPUTE_POLICY.pipelines,
        release: pointer,
      },
    });
  }
  expect((await call()).body.history).toMatchObject([
    { pointer },
    { pointer },
    { pointer: "unreadable" },
  ]);
  refuse(await call("/rollback", { apply: true }), 409, "no_previous_release");
  expect(versions()).toBe(3);
  expect(policyAudits()).toEqual([]);
});

test("rollback refuses to skip an unreadable policy row to restore an older release", async () => {
  await admit();
  const earlier = await promote();
  const candidate = await admit(b, "engine-unseen", "9.9.9-test");
  const latest = {
    provider: "nemar",
    release: candidate.release,
    images: { cuda: { digest: b, manifest_sha256: candidate.manifest_sha256 } },
  };
  insertPolicy({ ...DEFAULT_COMPUTE_POLICY, pipelines: { release: "invalid" } });
  insertPolicy({
    ...DEFAULT_COMPUTE_POLICY,
    pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, release: latest },
  });
  expect((await call()).body.history).toMatchObject([
    { version: 3, pointer: latest },
    { version: 2, pointer: "unreadable" },
    { version: 1, pointer: earlier },
  ]);
  const audits = policyAudits();
  refuse(await call("/rollback", { apply: true }), 409, "no_previous_release");
  expect(versions()).toBe(3);
  expect(policyAudits()).toEqual(audits);
});

test("rollback re-verifies the previous release and refuses tampered bytes", async () => {
  const object = await admit();
  await promote();
  await admit(b, "engine-unseen", "9.9.9-test");
  await promote(b);
  await h.records.put(
    releaseObjectKey(a),
    JSON.stringify({ ...object, manifest_sha256: "0".repeat(64) }),
  );
  const before = await current();
  const audits = policyAudits();
  refuse(await call("/rollback", { apply: true }), 409, "release_tampered");
  expect(versions()).toBe(2);
  expect(await current()).toEqual(before);
  expect(policyAudits()).toEqual(audits);
});

test("clear previews a policy an older Worker can read and removes the pointer on apply", async () => {
  await admit();
  await promote();
  const dry = await call("/clear", {});
  expect(dry.status).toBe(200);
  const oldSchema = ComputePolicySchema.extend({
    pipelines: ComputePolicySchema.shape.pipelines.omit({ release: true }),
  });
  expect(oldSchema.parse(dry.body.policy)).toEqual(DEFAULT_COMPUTE_POLICY);
  expect(versions()).toBe(1);
  const result = await call("/clear", { apply: true });
  expect(result.body).toMatchObject({ pointer: null, version: 2 });
  expect((await current()).policy).toEqual(DEFAULT_COMPUTE_POLICY);
  refuse(await call("/clear", { apply: true }), 409, "no_release");
});

test("policy set refuses to remove a release pointer and accepts the unchanged pointer", async () => {
  await admit();
  const pointer = await promote();
  refuse(
    await call("policy", { policy: DEFAULT_COMPUTE_POLICY }, "owner", "PUT"),
    409,
    "release_pointer_changed",
  );
  expect(versions()).toBe(1);
  const unchanged = await call("policy", { policy: (await current()).policy }, "owner", "PUT");
  expect(unchanged.status).toBe(200);
  expect(unchanged.body.policy.pipelines.release).toEqual(pointer);
  expect(versions()).toBe(2);
});

test("list shows both flavors, the current pointer and newest-first history", async () => {
  await admit();
  await admit(cpuDigest, "v0.1.12-cpu");
  const promoted = await call("/promote", { cuda: a, cpu: cpuDigest, apply: true, accept: true });
  expect(promoted.status).toBe(200);
  expect(promoted.body.pointer.images.cpu.digest).toBe(cpuDigest);
  expect((await call("policy", { policy: (await current()).policy }, "owner", "PUT")).status).toBe(
    200,
  );
  const listing = await call("", undefined, "admin");
  expect(listing.status).toBe(200);
  expect(listing.body).toMatchObject({
    current: promoted.body.pointer,
    truncated: false,
    history: [
      { version: 2, pointer: promoted.body.pointer },
      { version: 1, pointer: promoted.body.pointer },
    ],
  });
  expect(listing.body.releases).toHaveLength(2);
  expect(listing.body.releases).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ digest: a, release: "0.1.12", flavor: "cuda" }),
      expect.objectContaining({ digest: cpuDigest, release: "0.1.12", flavor: "cpu" }),
    ]),
  );
});

const canary = {
  datasets: ["nm000901", "nm000902"],
  recipes: ["nemar-floor"],
  input: "zarr",
} as const;
const put = (policy: object) => call("policy", { policy }, "owner", "PUT");

test("list evaluates the newest twenty releases by admission time", async () => {
  const original = await admit();
  const objects = await Promise.all(
    Array.from({ length: 21 }, async (_, index) => {
      // Admission time runs opposite to R2's key order.
      const digest = `sha256:${(21 - index).toString(16).padStart(64, "0")}`;
      const at = new Date(Date.UTC(2026, 11, 16, 0, 0, index)).toISOString();
      const object = {
        ...original,
        image: { digest, ref: `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}` },
        admitted: { ...original.admitted, at },
      };
      await h.records.put(releaseObjectKey(digest), JSON.stringify(object), {
        customMetadata: { admitted_at: at, release: object.release, flavor: object.flavor },
      });
      return digest;
    }),
  );
  const listing = await call();
  expect(listing.status).toBe(200);
  const releases = listing.body.releases as { digest: string; verdict: string }[];
  expect(releases.filter(({ verdict }) => verdict === "no_canary_policy")).toHaveLength(20);
  expect(releases.find(({ digest }) => digest === objects[0])?.verdict).toBe("not_read");
  expect(releases.find(({ digest }) => digest === objects.at(-1))?.verdict).toBe(
    "no_canary_policy",
  );
});

test("promotion previews and requires explicit acceptance for pending or absent canaries", async () => {
  await admit();
  const noPolicy = await call("/promote", { cuda: a, apply: true });
  refuse(noPolicy, 409, "canary_not_passed");
  expect(noPolicy.body.canary).toEqual({ verdict: "no_canary_policy", pairs: [] });
  expect(versions()).toBe(0);
  await promote();
  await admit(b, "engine-unseen", "9.9.9-test");
  const { policy } = await current();
  insertPolicy({ ...policy, pipelines: { ...policy.pipelines, canary } });
  expect((await call(`/${b}/candidate`, { apply: true })).status).toBe(200);
  const preview = await call("/promote", { cuda: b });
  expect(preview.body).toMatchObject({ dry_run: true, canary: { verdict: "pending" } });
  const before = versions();
  const pending = await call("/promote", { cuda: b, apply: true });
  refuse(pending, 409, "canary_not_passed");
  expect(pending.body.canary).toMatchObject({
    verdict: "pending",
    pairs: canary.datasets.map((dataset_id) => ({
      dataset_id,
      recipe: "nemar-floor",
      stamp_id: null,
    })),
  });
  expect(versions()).toBe(before);
  await promote(b);
  expect(versions()).toBe((before ?? 0) + 1);
});

test.each(["promote", "rollback"] as const)(
  "%s refuses a pointer that shares the bound candidate's tuple without writing",
  async (action) => {
    const other = `sha256:${"e".repeat(64)}`;
    await admit();
    await admit(b, "engine-unseen", "9.9.9-test");
    await admit(other, "engine-unseen", "9.9.9-test");
    // Rollback would restore the earlier pointer, which shares the candidate's tuple.
    if (action === "rollback") await promote(other);
    await promote();
    expect((await call(`/${b}/candidate`, { apply: true, canary })).status).toBe(200);
    const before = await current();
    const count = versions();
    const audits = policyAudits();
    const target = action === "promote" ? { cuda: other, accept: true } : {};
    for (const apply of [true, false]) {
      refuse(await call(`/${action}`, { ...target, apply }), 409, "release_tuple_shared");
    }
    if (action === "promote") {
      refuse(await call("/promote", { cuda: other, apply: true }), 409, "release_tuple_shared");
    }
    expect(await current()).toEqual(before);
    expect(versions()).toBe(count);
    expect(policyAudits()).toEqual(audits);
  },
);

test("candidate is owner-only and policy set cannot replace its bound digest", async () => {
  const object = await admit(a, "engine-unseen", "9.9.9-test");
  const { policy } = await current();
  refuse(await call(`/${a}/canary`, {}, "admin"), 409, "no_canary_policy");
  insertPolicy({ ...policy, pipelines: { ...policy.pipelines, canary } });
  refuse(await call(`/${a}/candidate`, { apply: true }, "admin"), 403, "owner_only");
  expect(versions()).toBe(1);
  expect((await call(`/${a}/candidate`, {})).body).toMatchObject({
    dry_run: true,
    candidate: {
      digest: a,
      manifest_sha256: object.manifest_sha256,
    },
  });
  expect(versions()).toBe(1);
  expect((await call(`/${a}/candidate`, { apply: true })).status).toBe(200);
  const boundPolicy = (await current()).policy;
  refuse(
    await put({
      ...boundPolicy,
      pipelines: {
        ...boundPolicy.pipelines,
        canary: { ...canary, candidate: { digest: b, manifest_sha256: object.manifest_sha256 } },
      },
    }),
    409,
    "release_pointer_changed",
  );
  refuse(
    await put({ ...boundPolicy, pipelines: { ...boundPolicy.pipelines, revoked: [a] } }),
    409,
    "release_pointer_changed",
  );
  expect(versions()).toBe(2);
});

test("release writer checks the written pointer against revoked digests", async () => {
  await admit();
  await promote();
  const object = await admit(b, "engine-unseen", "9.9.9-test");
  const { policy } = await current();
  const pipelines = {
    ...policy.pipelines,
    release: {
      provider: "nemar",
      release: object.release,
      images: { cuda: { digest: b, manifest_sha256: object.manifest_sha256 } },
    },
    revoked: [b],
  };
  expect(
    await putPolicy(h.env().DB, ids.owner, { ...policy, pipelines }, undefined, "policy", {
      releaseChange: true,
    }),
  ).toEqual({ ok: false, code: "release_revoked_while_current" });
  expect(versions()).toBe(1);

  // A conflicting historical row lets both routes reach the same refusal.
  insertPolicy({ ...policy, pipelines });
  const revoked = await call(`/${b}/revoke`, {});
  const policyPut = await put({ ...policy, pipelines });
  refuse(revoked, 409, "release_revoked_while_current");
  refuse(policyPut, 409, "release_revoked_while_current");
  expect(policyPut.body.error).toBe(revoked.body.error);
  expect(versions()).toBe(2);
});

test("only the owner revokes a digest and applying clears its candidate binding", async () => {
  await admit();
  await promote();
  await admit(b, "engine-unseen", "9.9.9-test");
  const { policy } = await current();
  insertPolicy({ ...policy, pipelines: { ...policy.pipelines, canary } });
  expect((await call(`/${b}/candidate`, { apply: true })).status).toBe(200);
  const before = await current();
  refuse(await call(`/${a}/revoke`, {}), 409, "release_revoked_while_current");
  refuse(await call(`/${a}/revoke`, { apply: true }), 409, "release_revoked_while_current");
  refuse(await call(`/${b}/revoke`, { apply: true }, "admin"), 403, "owner_only");
  expect((await call(`/${b}/revoke`, {})).body).toMatchObject({
    dry_run: true,
    policy: { pipelines: { canary, revoked: [b] } },
  });
  expect(await current()).toEqual(before);
  const applied = await call(`/${b}/revoke`, { apply: true });
  expect(applied.status).toBe(200);
  expect((await current()).policy.pipelines.canary).toEqual(canary);
  expect((await current()).policy.pipelines.revoked).toEqual([b]);
  refuse(await call(`/${b}/candidate`, { apply: true }), 409, "release_revoked");
  refuse(await call("/promote", { cuda: b, accept: true, apply: true }), 409, "release_revoked");
  expect(versions()).toBe(4);
});

test("revoke refuses a concurrent policy write through the compare-and-swap", async () => {
  const before = await current();
  const db = interceptingD1(
    h.env().DB,
    () => {},
    () => insertPolicy(before.policy),
  );
  refuse(
    await call(`/${b}/revoke`, { apply: true }, "owner", undefined, db),
    409,
    "policy_changed",
  );
  expect((await current()).policy.pipelines.revoked).toBeUndefined();
  expect(policyAudits()).toEqual([]);
});

test("rollback refuses a revoked release after moving the pointer and then revoking", async () => {
  await admit();
  await promote();
  await admit(b, "engine-unseen", "9.9.9-test");
  await promote(b);
  expect((await call(`/${a}/revoke`, { apply: true })).status).toBe(200);
  refuse(await call("/rollback", { apply: true }), 409, "release_revoked");
  expect(versions()).toBe(3);
});

test("clear refuses waiting revoked jobs and removes every release key after cancellation", async () => {
  await admit();
  await promote();
  const { policy } = await current();
  insertPolicy({ ...policy, pipelines: { ...policy.pipelines, canary, revoked: [b] } });
  const waiting = insertJob(h.db, { state: "created", source: "pipeline", account_id: ids.owner });
  h.db.run("UPDATE compute_jobs SET image_digest = ? WHERE id = ?", [b, waiting]);
  const blocked = await call("/clear", { apply: true });
  refuse(blocked, 409, "release_clear_waiting_jobs");
  expect(blocked.body.count).toBe(1);
  expect((await call(`/${b}`)).body.waiting_revoked_jobs).toBe(1);
  expect(versions()).toBe(2);
  h.db.run("DELETE FROM compute_jobs WHERE id = ?", [waiting]);
  const oldSchema = ComputePolicySchema.extend({
    pipelines: ComputePolicySchema.shape.pipelines.omit({
      release: true,
      canary: true,
      revoked: true,
    }),
  });
  expect(oldSchema.parse((await call("/clear", {})).body.policy)).toEqual(DEFAULT_COMPUTE_POLICY);
  expect((await call("/clear", { apply: true })).body).toMatchObject({ pointer: null, version: 3 });
  expect(oldSchema.parse((await current()).policy)).toEqual(DEFAULT_COMPUTE_POLICY);
});

test("clear refuses a revoked job that starts waiting immediately before the guarded write", async () => {
  insertPolicy({
    ...DEFAULT_COMPUTE_POLICY,
    pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, revoked: [b] },
  });
  const db = interceptingD1(
    h.env().DB,
    () => {},
    () => {
      const waiting = insertJob(h.db, {
        state: "created",
        source: "pipeline",
        account_id: ids.owner,
      });
      h.db.run("UPDATE compute_jobs SET image_digest = ? WHERE id = ?", [b, waiting]);
    },
  );
  const result = await call("/clear", { apply: true }, "owner", undefined, db);
  refuse(result, 409, "release_clear_waiting_jobs");
  expect(result.body.count).toBe(1);
  expect(versions()).toBe(1);
  expect(policyAudits()).toEqual([]);
});
