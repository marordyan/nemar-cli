/**
 * nemar-api's own backend descriptor (ADR 0197), as the real Worker serves it: every request goes
 * through `worker.fetch`, so the host fork, the `/nemar` mount and the global middleware are the
 * production ones, over a database with every migration. The contract itself, its refusals and the
 * descriptor of the other kind of backend are `test/backend-contract.unit.test.ts`.
 *
 * The last block is the reason the document exists: a client that knows only the descriptor finds a
 * dataset in the catalog, page by page, and reads its current manifest from the routes it names.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020";
import pkg from "../../package.json";
import {
  BACKEND_API_VERSION_HEADER,
  BACKEND_CONTRACT_VERSION,
  BACKEND_DESCRIPTOR_MAX_BYTES,
  BACKEND_DESCRIPTOR_PATH,
  type BackendDescriptor,
  type BackendPath,
  catalogListPath,
  currentManifestPath,
  expandBackendRoute,
  matchesDatasetId,
  parseBackendDescriptor,
  readCatalogListPage,
} from "../../shared/contract/backend";
import descriptorSchema from "../../shared/contract/backend-descriptor.schema.json";
import { dataPlaneManifestSchema } from "../../shared/contract/data-plane";
import {
  DATASET_ID_PREFIXES,
  generateDatasetId,
  isValidDatasetId,
} from "../src/services/datasetId";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { MEMBER_KEY, OWNER_KEY, type OidcHarness, startOidcHarness } from "./helpers/oidc-harness";
import { T0, edge, useRateLimitHarness } from "./helpers/rate-limit-harness";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

let h: OidcHarness;

beforeEach(async () => {
  h = await startOidcHarness();
});

async function descriptor(): Promise<BackendDescriptor> {
  const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH);
  expect(res.status, res.text).toBe(200);
  const result = parseBackendDescriptor(res.json);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.descriptor;
}

describe("nemar-api describes itself", () => {
  test("a client's parser and the JSON Schema accept it, and it says nothing the contract does not name", async () => {
    const parsed = await descriptor();
    expect(parsed.name).toBe("nemar");
    expect(parsed.capabilities).toEqual(["catalog", "manifest"]);
    // The parser drops what this version of the contract does not know, so equality is "nothing else".
    const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH);
    expect(res.json).toEqual(parsed as unknown as Record<string, unknown>);
    expect(res.text).not.toMatch(/https?:/);
    const ajv = new Ajv2020({ strict: true, strictRequired: false, strictTypes: false });
    const valid = ajv.compile(descriptorSchema);
    expect(valid(res.json), JSON.stringify(valid.errors)).toBe(true);
    expect(Buffer.byteLength(res.text)).toBeLessThanOrEqual(BACKEND_DESCRIPTOR_MAX_BYTES);
  });

  test("the same bytes with no credential, an API key, an unknown key or a session cookie", async () => {
    const anonymous = await h.call("GET", BACKEND_DESCRIPTOR_PATH);
    const callers: Record<string, string>[] = [
      { Authorization: `Bearer ${OWNER_KEY}` },
      { Authorization: `Bearer ${MEMBER_KEY}` },
      { Authorization: "Bearer nm_not-a-key" },
      { Authorization: "Basic bmVtYXI6eA==" },
      { Cookie: "nemar_session=not-a-session" },
    ];
    for (const headers of callers) {
      const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH, { headers });
      expect(res.status).toBe(200);
      expect(res.text, JSON.stringify(headers)).toBe(anonymous.text);
    }
  });

  test("the headers of an open document that carries the backend's version", async () => {
    const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(res.headers.get(BACKEND_API_VERSION_HEADER)).toBe(pkg.version);
    expect(res.json?.api_version).toBe(pkg.version);
    expect((await h.call("GET", "/health")).json?.version).toBe(pkg.version);
  });

  test("HEAD answers the same headers with no body, and no other method is routed", async () => {
    const head = await h.call("HEAD", BACKEND_DESCRIPTOR_PATH);
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(head.headers.get(BACKEND_API_VERSION_HEADER)).toBe(pkg.version);
    expect(head.headers.get("Cache-Control")).toBe("public, max-age=300");
    for (const method of ["POST", "PUT", "DELETE"]) {
      expect((await h.call(method, BACKEND_DESCRIPTOR_PATH, { body: {} })).status, method).toBe(
        404,
      );
    }
  });

  test("the contract version is the module's, not a literal of the route's own", async () => {
    expect((await descriptor()).contract_version).toBe(BACKEND_CONTRACT_VERSION);
  });

  test("a read requires no agreement: the slot is there and empty", async () => {
    const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH);
    expect(res.json).toHaveProperty("agreements", []);
  });
});

describe("where it answers", () => {
  test("under every name of the API host", async () => {
    for (const base of [
      "https://api.nemar.org",
      "https://api-test.nemar.org",
      "https://nemar-api-dev.sccn-org.workers.dev",
    ]) {
      const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH, { base });
      expect(res.status, base).toBe(200);
      expect(parseBackendDescriptor(res.json).ok, base).toBe(true);
    }
  });

  test("not under the /nemar mount, however it is spelled: the API's unrouted 404", async () => {
    const unrouted = await h.call("GET", "/nemar/.well-known/does-not-exist");
    for (const mount of ["nemar", "%6eemar", "n%65mar"]) {
      const res = await h.call("GET", `/${mount}${BACKEND_DESCRIPTOR_PATH}`);
      expect(res.status, mount).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get(BACKEND_API_VERSION_HEADER)).toBeNull();
      expect(res.json).toEqual({
        ...unrouted.json,
        message: `Route GET /nemar${BACKEND_DESCRIPTOR_PATH} not found`,
      });
    }
  });

  test("not on the data, zarr, MCP or derivative host", async () => {
    for (const host of ["data", "zarr", "mcp", "derivatives"]) {
      const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH, {
        base: `https://${host}.nemar.org`,
      });
      expect(res.status, host).toBe(404);
      expect(res.text, host).not.toContain("contract_version");
    }
  });
});

describe("the API's ordinary middleware applies, with no exemption", () => {
  const limiter = useRateLimitHarness();

  test("the maintenance mode answers for it", async () => {
    const env = { MAINTENANCE_MODE: "full" as Bindings["MAINTENANCE_MODE"] };
    const res = await h.call("GET", BACKEND_DESCRIPTOR_PATH, { env });
    expect(res.status).toBe(503);
    expect(res.text).not.toContain("contract_version");
  });

  test("the rate limiter counts it", async () => {
    const address = "203.0.113.78";
    const request = {
      headers: edge(address),
      env: { ENVIRONMENT: "production" } as Partial<Bindings>,
      bypass: false,
    };
    expect((await h.call("GET", BACKEND_DESCRIPTOR_PATH, request)).status).toBe(200);
    await limiter.seed(`ip:${address}`, { count: 1000, warned: false, windowEnd: T0 + 30_000 });
    expect((await h.call("GET", BACKEND_DESCRIPTOR_PATH, request)).status).toBe(429);
  });
});

describe("the ids it may be asked for are the allocator's", () => {
  test("every id the API accepts matches, and no id of another prefix or width does", async () => {
    const parsed = await descriptor();
    expect(DATASET_ID_PREFIXES.length).toBeGreaterThan(0);
    const prefixes = [...DATASET_ID_PREFIXES, "ds", "zz", "nmx", "n", ""];
    const numbers = ["000001", "099999", "00001", "0000001", "00000a"];
    for (const id of prefixes.flatMap((prefix) => numbers.map((n) => `${prefix}${n}`))) {
      expect(matchesDatasetId(parsed, id), id).toBe(isValidDatasetId(id));
    }
    for (const prefix of DATASET_ID_PREFIXES) {
      expect(matchesDatasetId(parsed, `${prefix}000001`), prefix).toBe(true);
    }
  });

  test("a match is not a claim to hold the id: a number above the cap matches, and is a 400", async () => {
    const parsed = await descriptor();
    expect(matchesDatasetId(parsed, "nm999999")).toBe(true);
    expect(isValidDatasetId("nm999999")).toBe(false);
    const item = parsed.routes.catalog_item as BackendPath;
    const res = await h.call("GET", expandBackendRoute(item, { id: "nm999999" }) as string);
    expect(res.status).toBe(400);
  });

  test("it takes what the allocator gives out", async () => {
    const parsed = await descriptor();
    const db = realD1(freshDb());
    for (const sandbox of [false, true]) {
      const id = await generateDatasetId(db, sandbox);
      expect(matchesDatasetId(parsed, id), id).toBe(true);
    }
  });

  test("the route holds no prefix of its own: a list beside the allocator's would drift from it", async () => {
    expect((await descriptor()).datasets.ids).toEqual({ prefixes: DATASET_ID_PREFIXES, digits: 6 });
    const source = readFileSync(
      join(import.meta.dir, "../src/routes/backend-descriptor.ts"),
      "utf8",
    );
    // A prefix as code writes one: between quotes.
    for (const prefix of DATASET_ID_PREFIXES) {
      expect(source).not.toMatch(new RegExp(`["'\`]${prefix}["'\`]`));
    }
  });
});

describe("a client reads this backend from the descriptor alone", () => {
  const PUBLISHED = "nm000132";
  const MANIFEST = readFileSync(
    join(import.meta.dir, "fixtures/manifest-nm000132-v1.1.1.json"),
    "utf8",
  );
  let s3: S3ManifestStandin;

  beforeAll(() => {
    s3 = startS3ManifestStandin();
    s3.put(`/${PUBLISHED}/version/v1.1.1.json`, MANIFEST);
  });
  afterAll(() => s3.stop());

  function seed(id: string, name: string, version?: string): void {
    h.db
      .prepare(
        `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
         VALUES (?, ?, ?, 'active', 'public', 0)`,
      )
      .run(id, name, h.ids.owner);
    if (version === undefined) return;
    h.db
      .prepare(
        "INSERT INTO dataset_versions (dataset_id, version, doi, provider) VALUES (?, ?, ?, 'ezid')",
      )
      .run(id, version, `10.5072/FK2${id}`);
  }

  beforeEach(() => {
    resetManifestAnswerMemo();
    // `1.1.1` as the version column holds it: the item answers the tag, which is what the path takes.
    seed(PUBLISHED, "Error-related negativity", "1.1.1");
    seed("nm000200", "No version yet");
  });

  const env = (): Partial<Bindings> => ({
    DATA_BASE_URL: "https://data.nemar.org",
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
  });

  const item = async (parsed: BackendDescriptor, id: string) =>
    h.call("GET", expandBackendRoute(parsed.routes.catalog_item as BackendPath, { id }) as string);

  test("the catalog item's version fills the manifest route, and the manifest is there", async () => {
    const parsed = await descriptor();
    const answer = await item(parsed, PUBLISHED);
    expect(answer.status, answer.text).toBe(200);
    const manifest = currentManifestPath(parsed, PUBLISHED, answer.json);
    expect(manifest).toEqual({ ok: true, path: `/data/${PUBLISHED}/v1.1.1/manifest.json` });
    const res = await h.call("GET", manifest.ok ? manifest.path : "", { env: env() });
    expect(res.status, res.text.slice(0, 200)).toBe(200);
    const entries = dataPlaneManifestSchema.parse(JSON.parse(res.text));
    expect(entries.map((e) => e.path).sort()).toEqual(
      Object.keys(JSON.parse(MANIFEST).files).sort(),
    );
  });

  test("a 401 is a refused credential, not a missing dataset", async () => {
    h.db.run("UPDATE datasets SET visibility = 'private' WHERE dataset_id = 'nm000200'");
    const parsed = await descriptor();
    const path = expandBackendRoute(parsed.routes.catalog_item as BackendPath, { id: "nm000200" });
    const ask = async (key?: string) => (await h.call("GET", path as string, { key })).status;
    expect(await ask()).toBe(404);
    expect(await ask(MEMBER_KEY)).toBe(404);
    expect(await ask("nm_not-a-key")).toBe(401);
    expect(await ask(OWNER_KEY)).toBe(200);
  });

  test("a dataset with no version has no current manifest, and an unknown id is a 404", async () => {
    const parsed = await descriptor();
    const none = await item(parsed, "nm000200");
    expect(none.status).toBe(200);
    expect(currentManifestPath(parsed, "nm000200", none.json)).toEqual({
      ok: false,
      reason: "no_current_ref",
    });
    expect((await item(parsed, "nm000999")).status).toBe(404);
  });

  test.each([
    { limit: undefined, pages: 3 },
    { limit: 50, pages: 6 },
  ])(
    "following the pages reads every entry of the catalog once, $limit at a time",
    async ({ limit, pages }) => {
      for (let n = 300; n < 530; n++) seed(`nm000${n}`, `Dataset ${n}`);
      const parsed = await descriptor();
      const entries: { id: string; name: string }[] = [];
      let read = 0;
      let path = catalogListPath(parsed, limit);
      const asked: BackendPath[] = [];
      while (path !== null && asked.length < 10) {
        asked.push(path);
        const answer = await h.call("GET", path);
        expect(answer.status, answer.text.slice(0, 200)).toBe(200);
        // The size the route used is the one the descriptor made the client ask for.
        const size = new URL(path, "https://api.nemar.org").searchParams.get("limit");
        expect(String(answer.json?.limit)).toBe(size as string);
        const page = readCatalogListPage(parsed, answer.json, read, limit);
        if (!page.ok) throw new Error(page.reason);
        expect(page.dropped).toBe(0);
        entries.push(...page.entries);
        read += page.read;
        path = page.next;
      }
      expect(path).toBeNull();
      // 232 datasets: full pages of the size asked for, a short one, and the empty one that ends it.
      expect(asked).toHaveLength(pages);
      const rows = h.db
        .query<{ id: string; name: string }, []>("SELECT dataset_id AS id, name FROM datasets")
        .all();
      const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
      expect(rows).toHaveLength(232);
      expect([...entries].sort(byId)).toEqual([...rows].sort(byId));
    },
  );

  test("the OpenAPI document is where the descriptor says, open to anyone", async () => {
    const parsed = await descriptor();
    expect(parsed.openapi.auth).toBe("none");
    const res = await h.call("GET", parsed.openapi.path);
    expect(res.status).toBe(200);
    expect(res.json).toHaveProperty("openapi");
  });
});
