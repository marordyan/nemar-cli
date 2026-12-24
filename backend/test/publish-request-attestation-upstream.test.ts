/** CI TIER: unit-pure. Real publication routes and local GitHub and registry stand-ins. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  type StandIn,
  standInUrlFor,
  startStandIn,
} from "../../test/fixtures/license-lineage/stand-in";
import { reconcileAttestationUpstream } from "../src/services/attestation-upstream";
import { realD1 } from "./helpers/d1";
import { SCREENED_HEAD, seedPublicationReview, seedUser } from "./helpers/publication-review";
import { PROD_DATASET, createHarness, hookedD1 } from "./helpers/publication-review-harness";

const h = createHarness();
const DEPOSITOR_KEY = "upstream-depositor-key-0123456789abcdef";
const ADMIN_KEY = "upstream-admin-key-0123456789abcdef";
const CONCEPT = "10.5281/zenodo.11048928";
const VERSIONED = "10.5281/zenodo.11048929";
const ZENODO_NC = "10.5281/zenodo.22967622";
const ZENODO_BY = "10.5281/zenodo.24539621";
const ACCEPTED_AT = "2026-12-10 00:00:00";
const PREFLIGHT = {
  version: 1,
  scanner: "nemar-cli@0.10.74",
  scan: {
    scanned_at: "2026-12-10T00:00:00.000Z",
    status: "not-screened",
    incomplete: false,
    incomplete_reasons: [],
    files: { total: 2, edf_bdf: 0, header_read: 0, header_read_failed: 0 },
    findings_by_kind: {},
    edf_bdf_files_flagged: 0,
    unscreened_formats: { ".eeg": 1 },
    read_failures: {},
  },
  acknowledged_via: "flag",
};

let registries: StandIn;
let depositorId: number;
const refused: string[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const target = standInUrlFor(url, registries.bases);
    if (target !== null) return realFetch(new Request(target, req));
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return realFetch(req);
    refused.push(url.hostname);
    return Promise.reject(new Error(`this test file does not reach ${url.hostname}`));
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(async () => {
  registries = startStandIn();
  refused.length = 0;
  await seedUser(h.db, "upstreamadmin", "admin", ADMIN_KEY);
  depositorId = await seedUser(h.db, "upstreamdepositor", "member", DEPOSITOR_KEY);
  h.db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox, github_repo)
     VALUES (?, 'A sufficiently descriptive title for the dataset', ?, 'active', 'private', 0, ?)`,
    [PROD_DATASET, depositorId, `nemarDatasets/${PROD_DATASET}`],
  );
});
afterEach(() => {
  registries.stop();
  expect(refused).toEqual([]);
});

function storeAttestation(upstream_source: string | null, deposit_type = "redistribution"): string {
  const column = JSON.stringify({
    deposit_type,
    key_status: "retained",
    deidentified: 1,
    no_duplicate: deposit_type === "redistribution" ? 1 : null,
    upstream_source,
    accepted_at: ACCEPTED_AT,
    identifier_preflight: PREFLIGHT,
  });
  h.db.run("UPDATE datasets SET attestation = ? WHERE dataset_id = ?", [column, PROD_DATASET]);
  return column;
}

function stored(): string | null {
  return (
    h.db
      .query<{ attestation: string | null }, [string]>(
        "SELECT attestation FROM datasets WHERE dataset_id = ?",
      )
      .get(PROD_DATASET)?.attestation ?? null
  );
}

function isDescriptionRead(method: string, path: string): boolean {
  return method === "GET" && /\/contents\/dataset_description\.json$/.test(path);
}

function declares(entry: { DOI: string; Version?: string }, initialFailures = 0): void {
  const description = JSON.stringify({
    Name: "A sufficiently descriptive dataset title",
    Authors: ["Ada Lovelace"],
    EthicsApprovals: ["Approved by an institutional review board"],
    License: "CC-BY-4.0",
    SourceDatasets: [entry],
  });
  let reads = 0;
  h.githubAnswer = (req, path) => {
    if (!isDescriptionRead(req.method, path)) return null;
    if (reads++ < initialFailures) return new Response("{}", { status: 500 });
    return Response.json({ encoding: "base64", content: btoa(description) });
  };
}

const descriptionReads = () =>
  h.calls.filter(({ method, path }) => isDescriptionRead(method, path)).length;

async function publish(action = "request") {
  const res = await h.app.request(
    `/datasets/${PROD_DATASET}/publish/${action}`,
    { method: "POST", headers: { Authorization: `Bearer ${DEPOSITOR_KEY}` } },
    h.env(),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function auditRows() {
  return h.db
    .query<{ user_id: number; resource_type: string; resource_id: string; details: string }, []>(
      `SELECT user_id, resource_type, resource_id, details
     FROM audit_log WHERE action = 'attestation_upstream_derived' ORDER BY id`,
    )
    .all();
}

async function reviewDetail(): Promise<Record<string, unknown>> {
  const res = await h.app.request(
    `/admin/publish/${PROD_DATASET}/review`,
    { headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
    h.env(),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

const shapes = [
  { name: "concept DOI", previous: CONCEPT, entry: { DOI: VERSIONED }, current: VERSIONED },
  {
    name: "DOI query suffix",
    previous: "10.7910/DVN/SG9TMD&version=2.0",
    entry: { DOI: "10.7910/DVN/SG9TMD", Version: "2.0" },
    current: "10.7910/DVN/SG9TMD",
  },
  {
    name: "broken supplement DOI",
    previous: "https://doi.org/10.1371/journal.pone.0000001.s001",
    entry: { DOI: "doi:10.5061/dryad.abc12" },
    current: "10.5061/dryad.abc12",
  },
];

test.each(shapes)(
  "derives a corrected upstream source ($name)",
  async ({ name, previous, entry, current }) => {
    const before = storeAttestation(previous);
    declares(entry);
    const res = await publish();
    expect(res.status).toBe(200);
    expect(res.body.upstream_source_derived).toEqual({ previous, current });

    const { upstream_source_attested, upstream_source_derived_at, ...fields } = JSON.parse(
      stored() ?? "null",
    );
    expect(upstream_source_attested).toBe(previous);
    expect(new Date(upstream_source_derived_at).toISOString()).toBe(upstream_source_derived_at);
    expect(fields).toEqual({ ...JSON.parse(before), upstream_source: current });
    expect(
      auditRows().map(({ details, ...row }) => ({ ...row, details: JSON.parse(details) })),
    ).toEqual([
      {
        user_id: depositorId,
        resource_type: "dataset",
        resource_id: PROD_DATASET,
        details: { previous, current },
      },
    ]);
    expect((await reviewDetail()).attestation_upstream).toEqual({
      attested: previous,
      current,
      derived_at: upstream_source_derived_at,
    });
    console.info(
      `[upstream evidence] ${name}: ${JSON.parse(before).upstream_source} -> ${fields.upstream_source}`,
    );
  },
);

test.each([
  { name: CONCEPT, original: CONCEPT },
  { name: "not set", original: null },
])("a second derivation keeps the upload value ($name)", async ({ original }) => {
  storeAttestation(original);
  declares({ DOI: VERSIONED });
  expect((await publish()).status).toBe(200);
  expect((await publish("withdraw")).status).toBe(200);

  declares({ DOI: ZENODO_BY });
  const second = await publish();
  expect(second.status).toBe(200);
  expect(second.body.upstream_source_derived).toEqual({ previous: VERSIONED, current: ZENODO_BY });
  expect(JSON.parse(stored() ?? "null")).toMatchObject({
    upstream_source_attested: original,
    upstream_source: ZENODO_BY,
  });
  expect(auditRows().map((row) => JSON.parse(row.details))).toEqual([
    { previous: original, current: VERSIONED },
    { previous: VERSIONED, current: ZENODO_BY },
  ]);
});

test("a consistent upstream leaves the attestation byte-for-byte, without an audit row or review detail", async () => {
  const before = storeAttestation("https://doi.org/10.5281/ZENODO.11048929");
  declares({ DOI: VERSIONED });
  const res = await publish();
  expect(res.status).toBe(200);
  expect(res.body).not.toHaveProperty("upstream_source_derived");
  expect(stored()).toBe(before);
  expect(auditRows()).toEqual([]);
  expect((await reviewDetail()).attestation_upstream).toBeNull();
});

test.each(["owner", "absent"])(
  "only reads SourceDatasets for redistribution (%s)",
  async (kind) => {
    declares({ DOI: VERSIONED });
    const before = kind === "owner" ? storeAttestation(CONCEPT, "owner") : null;
    const res = await publish();
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("upstream_source_derived");
    expect(stored()).toBe(before);
    expect(auditRows()).toEqual([]);
    const otherReads = descriptionReads();
    expect((await publish("withdraw")).status).toBe(200);

    const consistent = storeAttestation(VERSIONED);
    const beforeRedistribution = descriptionReads();
    expect((await publish()).status).toBe(200);
    const redistributionReads = descriptionReads() - beforeRedistribution;
    expect(redistributionReads).toBe(otherReads + 1);
    expect(stored()).toBe(consistent);
    console.info(
      `[upstream evidence] description reads: ${kind} ${otherReads}, redistribution ${redistributionReads}`,
    );
  },
);

test("three failed GitHub attempts leave the attestation unchanged and let the request through", async () => {
  const before = storeAttestation(CONCEPT);
  declares({ DOI: VERSIONED }, 3);
  const res = await publish();
  expect(res.status).toBe(200);
  expect(descriptionReads()).toBeGreaterThan(3);
  expect(res.body).not.toHaveProperty("upstream_source_derived");
  expect(stored()).toBe(before);
  expect(auditRows()).toEqual([]);
});

test("a private dataset that was once published keeps its attestation", async () => {
  const before = storeAttestation(CONCEPT);
  h.db.run("UPDATE datasets SET first_published_at = ? WHERE dataset_id = ?", [
    ACCEPTED_AT,
    PROD_DATASET,
  ]);
  declares({ DOI: VERSIONED });
  const res = await publish();
  expect(res.status).toBe(200);
  expect(res.body).not.toHaveProperty("upstream_source_derived");
  expect(stored()).toBe(before);
  expect(auditRows()).toEqual([]);
});

test("the license-evidence gate sees the corrected upstream before deciding", async () => {
  h.envOverrides = { LICENSE_EVIDENCE_GATE: "on" };
  storeAttestation(ZENODO_NC);
  declares({ DOI: ZENODO_BY });
  const res = await publish();
  console.info(`[upstream evidence] gate: HTTP ${res.status} ${res.body.status ?? res.body.code}`);
  expect(res.status).toBe(200);
  expect(res.body.status).toBe("requested");
});

test("the review inputs name only the corrected upstream", async () => {
  storeAttestation(ZENODO_NC);
  declares({ DOI: ZENODO_BY });
  expect((await publish()).status).toBe(200);
  const row = h.db.query<{ id: number }, []>("SELECT id FROM publication_requests").get();
  if (!row) throw new Error("publication request missing");
  const reviewId = seedPublicationReview(h.db, {
    requestId: row.id,
    datasetId: PROD_DATASET,
    state: "dispatched",
    claimed: true,
  });
  h.db.run(
    "UPDATE publication_requests SET identifier_screen_status = 'clean', identifier_screen_report = ? WHERE id = ?",
    [JSON.stringify({ version: 1, head: SCREENED_HEAD }), row.id],
  );
  const inputs = await h.app.request(
    "/webhooks/publication-review-inputs",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Token": await h.tokenFor(reviewId),
      },
      body: JSON.stringify({ review_id: reviewId, dataset_id: PROD_DATASET }),
    },
    h.env(),
  );
  expect(inputs.status).toBe(200);
  const body = (await inputs.json()) as { lineage: { sources: { id: string }[] } };
  expect(body.lineage.sources.map(({ id }) => id)).toEqual([ZENODO_BY]);
});

test("a racing attestation write wins and produces no derivation audit row", async () => {
  const before = storeAttestation(CONCEPT);
  const racing = JSON.stringify({ ...JSON.parse(before), key_status: "destroyed" });
  declares({ DOI: VERSIONED });
  let landed = false;
  const db = hookedD1(realD1(h.db), {
    batch: async (sqls) => {
      if (!sqls.some((sql) => sql.includes("upstream_source_derived_at"))) return;
      h.db.run("UPDATE datasets SET attestation = ? WHERE dataset_id = ?", [racing, PROD_DATASET]);
      landed = true;
    },
  });
  expect(
    await reconcileAttestationUpstream(h.env({ DB: db }), {
      datasetId: PROD_DATASET,
      repo: PROD_DATASET,
      userId: depositorId,
    }),
  ).toEqual({ kind: "keep", why: "row_changed" });
  expect(landed).toBe(true);
  expect(stored()).toBe(racing);
  expect(auditRows()).toEqual([]);
});
