/** CI TIER: process. Starts local workerd for the D1 binding. */
import { expect, test } from "bun:test";
import { DEFAULT_COMPUTE_POLICY } from "../../shared/contract/compute";
import { ComputePolicyUnreadable, getPolicy, putPolicy } from "../src/services/compute-policy";
import { COMPUTE_RELEASE_CANCEL_SQL } from "../src/services/compute-release";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_KEYS, makeComputeApp } from "./helpers/compute-app";
import { jobId } from "./helpers/compute-ledger";
import { seedUser } from "./helpers/compute-seed";
import { miniflareD1ForFile } from "./helpers/miniflare-d1";

const database = miniflareD1ForFile();
const handle = makeComputeApp();
const policy = {
  ...DEFAULT_COMPUTE_POLICY,
  retention: { ...DEFAULT_COMPUTE_POLICY.retention, recordsYears: 12 },
};
// The 0.10.77 reader discarded these members. This Worker validates and returns them.
const release = {
  provider: "nemar",
  release: "0.1.12",
  images: { cuda: { digest: `sha256:${"a".repeat(64)}`, manifest_sha256: "b".repeat(64) } },
};
const candidate = { digest: `sha256:${"c".repeat(64)}`, manifest_sha256: "d".repeat(64) };
const canary = { datasets: ["nm000901"], recipes: ["nemar-floor"], input: "zarr", candidate };
const revoked = [`sha256:${"e".repeat(64)}`];
const promotedPolicy = { ...policy, pipelines: { ...policy.pipelines, release } };
const forwardPolicy = {
  ...promotedPolicy,
  pipelines: { ...promotedPolicy.pipelines, canary, revoked },
};

async function storePolicy(db: D1Database, owner: number, value: unknown): Promise<void> {
  await db
    .prepare("INSERT INTO compute_policy (policy_json, set_by) VALUES (?, ?)")
    .bind(JSON.stringify(value), owner)
    .run();
}

test("reads a stored policy without a release pointer exactly as before", async () => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, policy);

  expect((await getPolicy(db)).policy).toEqual(policy);
});

test("retains the release pointer, canary configuration and revoked digests", async () => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, forwardPolicy);

  const result = await getPolicy(db);
  expect(result.policy).toEqual(forwardPolicy);
});

const invalidMembers: readonly [string, object][] = [
  ["empty datasets", { canary: { ...canary, datasets: [] } }],
  ["eleven datasets", { canary: { ...canary, datasets: Array(11).fill("nm000901") } }],
  ["bad dataset id", { canary: { ...canary, datasets: ["nm1000000"] } }],
  ["empty recipes", { canary: { ...canary, recipes: [] } }],
  ["nine recipes", { canary: { ...canary, recipes: Array(9).fill("nemar-floor") } }],
  ["bad recipe name", { canary: { ...canary, recipes: ["Not A Recipe"] } }],
  ["bad input", { canary: { ...canary, input: "other" } }],
  ["unknown canary member", { canary: { ...canary, unexpected: true } }],
  ["unknown candidate member", { canary: { ...canary, candidate: { ...candidate, other: true } } }],
  [
    "bad candidate digest",
    { canary: { ...canary, candidate: { ...candidate, digest: "latest" } } },
  ],
  ["sixty-five revocations", { revoked: Array(65).fill(revoked[0]) }],
  ["bad revoked digest", { revoked: ["latest"] }],
];

async function ownerApi(db: D1Database) {
  const owner = await seedUser(db, { role: "owner" });
  await db
    .prepare(`INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)
      ON CONFLICT(api_key_hash) DO UPDATE SET user_id = excluded.user_id`)
    .bind(owner, await hashApiKey(COMPUTE_KEYS.owner), COMPUTE_KEYS.owner.slice(0, 8))
    .run();
  const call = (value?: object) =>
    handle(
      new Request("http://api.test/admin/compute/policy", {
        method: value === undefined ? "GET" : "PUT",
        headers: {
          Authorization: `Bearer ${COMPUTE_KEYS.owner}`,
          "Content-Type": "application/json",
        },
        body: value === undefined ? undefined : JSON.stringify({ policy: value }),
      }),
      { DB: db, ENVIRONMENT: "test" } as Bindings,
    );
  return { owner, call };
}

test("HTTP PUT refuses changes to both canary and revoked and accepts their existing values", async () => {
  const db = database.d1;
  const { owner, call } = await ownerApi(db);
  await storePolicy(db, owner, forwardPolicy);
  const response = await call();
  expect(response.status).toBe(200);
  expect((await response.json()).policy).toEqual(forwardPolicy);
  const before = await getPolicy(db);
  for (const pipelines of [
    { ...forwardPolicy.pipelines, canary: { ...canary, input: "bids" } },
    { ...forwardPolicy.pipelines, revoked: [] },
  ]) {
    const refused = await call({ ...forwardPolicy, pipelines });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "release_pointer_changed" });
    expect(await getPolicy(db)).toEqual(before);
  }
  expect((await call(forwardPolicy)).status).toBe(200);
});

test("stored invalid canary or revocation members fail closed and writes refuse their bounds", async () => {
  const db = database.d1;
  const { owner, call } = await ownerApi(db);
  for (const [label, members] of invalidMembers) {
    const input = { ...forwardPolicy, pipelines: { ...forwardPolicy.pipelines, ...members } };
    await storePolicy(db, owner, input);
    await expect(getPolicy(db), label).rejects.toThrow(ComputePolicyUnreadable);
    const refused = await call();
    expect(refused.status, label).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "policy_unreadable" });
    expect(await putPolicy(db, owner, input)).toMatchObject({ ok: false, code: "invalid_policy" });
    expect((await call(policy)).status, label).toBe(503);
  }
});

test("account cancellation SQL still uses the stored record retention years", async () => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, forwardPolicy);
  const job = jobId(1);
  await db
    .prepare(
      `INSERT INTO compute_jobs (id, account_id, source, kind, app_id, app_version, spec_digest,
                                partition, pool, nodes, cores_per_node, minutes)
       VALUES (?, ?, 'cli', 'batch', 'nemar-launch', '1.0.0', ?, 'shared', 'cpu', 1, 4, 60)`,
    )
    .bind(job, owner, "a".repeat(64))
    .run();
  await db.prepare(COMPUTE_RELEASE_CANCEL_SQL).bind(owner).run();

  const retainedForPolicyYears = await db
    .prepare(
      "SELECT retention_until = datetime(ended_at, ?) AS matches FROM compute_jobs WHERE id = ?",
    )
    .bind(`+${policy.retention.recordsYears} years`, job)
    .first<number>("matches");
  expect(retainedForPolicyYears).toBe(1);
});

test.each([
  ["at the top level", { ...forwardPolicy, extra: true }],
  ["under pipelines", { ...forwardPolicy, pipelines: { ...forwardPolicy.pipelines, other: true } }],
])("rejects unknown stored keys %s", async (_where, input) => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, input);

  await expect(getPolicy(db)).rejects.toThrow(ComputePolicyUnreadable);
});
