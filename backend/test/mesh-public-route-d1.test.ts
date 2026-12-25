/**
 * The public MeSH routes, `GET /mesh/lookup/descriptor` and `GET /mesh`, driven through the
 * Worker's own entry point (`worker.fetch`) with the global middleware in place (CORS, the rate
 * limiter, which runs here since the environment is not `development`), over Miniflare D1 (the
 * implementation `wrangler --local` runs) with every migration applied. The served releases are
 * the committed desc2026 excerpt, written and activated by the production store functions with
 * only the activation floors lowered; no row is inserted by hand.
 *
 * The current release is begun with this UTC year as its MeSH year, so it reads `current` in any
 * year; the stale one a year earlier. The rate limiter's `caches.default` is the in-memory Cache
 * double the limiter's own tests use, since Bun has no Cache API.
 *
 * CI TIER: unit-pure. Offline: no network at all.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Miniflare } from "miniflare";
import {
  meshErrorSchema,
  meshLookupResponseSchema,
  meshServiceSchema,
} from "../../shared/contract/mesh";
import worker from "../src/index";
import { __setD1GuardTimingForTests } from "../src/lib/d1-guard";
import {
  ERROR_REASON_HEADER,
  __resetServerErrorCapForTests,
} from "../src/middleware/server-errors";
import {
  MESH_ACKNOWLEDGMENT,
  MESH_STALE_NOTICE,
  MESH_TERMS_URL,
} from "../src/services/mesh/attribution";
import {
  type MeshSource,
  activateMeshGeneration,
  beginMeshGeneration,
  readMeshMirrorState,
  writeMeshDescriptorBatch,
} from "../src/services/mesh/store";
import type { Bindings } from "../src/types/bindings";
import { InMemoryCache } from "./helpers/cache";
import { MESH_TEST_FLOORS, meshFixtureRecords } from "./helpers/mesh-mirror";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne } from "./helpers/miniflare-lifecycle";

const CURRENT_YEAR = new Date().getUTCFullYear();
const STALE_YEAR = CURRENT_YEAR - 1;
const LAST_MODIFIED = "Wed, 12 Aug 2026 18:33:47 GMT";
const FOREIGN_ORIGIN = "https://example.org";
const LOOKUP = "/mesh/lookup/descriptor";

/** NLM's own body for `label=electroencephalography&match=exact&limit=1`, recorded 2026-12-03. */
const NLM_EEG_BODY =
  '[{"resource":"http://id.nlm.nih.gov/mesh/D004569","label":"Electroencephalography"}]';

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let currentDb: D1Database;
let staleDb: D1Database;
let emptyDb: D1Database;
/** Its release table is gone, so the mirror's state cannot be read. */
let stateBrokenDb: D1Database;
/** Loaded, then its label index is dropped, so the state reads and a contains lookup fails. */
let searchBrokenDb: D1Database;
let originalCaches: unknown;

function sourceFor(year: number): MeshSource {
  return {
    meshYear: year,
    url: `https://nlmpubs.nlm.nih.gov/projects/mesh/MESH_FILES/xmlmesh/desc${year}.gz`,
    lastModified: LAST_MODIFIED,
    etag: `"etag-${year}"`,
  };
}

/** Serve the excerpt as `year`'s release, through the production store path. */
async function loadAs(db: D1Database, year: number): Promise<void> {
  const now = new Date();
  const begun = await beginMeshGeneration(db, sourceFor(year), now);
  if (!("generation" in begun)) throw new Error(`no new generation: ${JSON.stringify(begun)}`);
  const records = await meshFixtureRecords();
  const written = await writeMeshDescriptorBatch(
    db,
    begun.generation,
    records,
    records.length,
    now,
  );
  if (!written.written) throw new Error("the fixture batch was not written");
  const activated = await activateMeshGeneration(db, begun.generation, now, MESH_TEST_FLOORS);
  if (!activated.activated) throw new Error(`not activated: ${JSON.stringify(activated)}`);
}

beforeAll(() => {
  originalCaches = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = { default: new InMemoryCache() };
});

/**
 * The file's Miniflare: five databases with every migration applied, the release loaded into each that
 * needs one, and two broken on purpose. The start runs again on a replacement; each test reads the
 * handles in its `beforeEach`.
 */
const d1Databases = {
  CURRENT: "mesh-public-current",
  STALE: "mesh-public-stale",
  EMPTY: "mesh-public-empty",
  STATE_BROKEN: "mesh-public-state-broken",
  SEARCH_BROKEN: "mesh-public-search-broken",
};
const kept = keepMiniflareForFile({
  start: () =>
    startMiniflareWithD1Template(
      Object.values(d1Databases),
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases,
        }),
      async (mf) => {
        const current = (await mf.getD1Database("CURRENT")) as unknown as D1Database;
        const stale = (await mf.getD1Database("STALE")) as unknown as D1Database;
        const empty = (await mf.getD1Database("EMPTY")) as unknown as D1Database;
        const stateBroken = (await mf.getD1Database("STATE_BROKEN")) as unknown as D1Database;
        const searchBroken = (await mf.getD1Database("SEARCH_BROKEN")) as unknown as D1Database;
        await loadAs(current, CURRENT_YEAR);
        await loadAs(stale, STALE_YEAR);
        await loadAs(stateBroken, CURRENT_YEAR);
        await stateBroken.prepare("DROP TABLE mesh_releases").run();
        await loadAs(searchBroken, CURRENT_YEAR);
        await searchBroken.prepare("DROP TABLE mesh_label_fts").run();
        return {
          currentDb: current,
          staleDb: stale,
          emptyDb: empty,
          stateBrokenDb: stateBroken,
          searchBrokenDb: searchBroken,
        };
      },
    ),
  probe: ({ currentDb }) => selectOne(currentDb),
});

beforeEach(() => {
  ({ currentDb, staleDb, emptyDb, stateBrokenDb, searchBrokenDb } = kept.current);
});

afterAll(() => {
  (globalThis as { caches?: unknown }).caches = originalCaches;
});

function call(
  path: string,
  db: D1Database = currentDb,
  mount = "",
  origin = FOREIGN_ORIGIN,
  extraEnv: Partial<Bindings> = {},
): Promise<Response> {
  return worker.fetch(
    new Request(`https://api.nemar.org${mount}${path}`, {
      headers: { Origin: origin, "CF-Connecting-IP": "203.0.113.41" },
    }),
    // Not `development`: that environment skips the rate limiter.
    {
      DB: db,
      ENVIRONMENT: "test",
      API_BASE_URL: "https://api.nemar.org",
      ...extraEnv,
    } as unknown as Bindings,
    ctx,
  );
}

const lookup = (query: string, db?: D1Database, mount?: string) =>
  call(`${LOOKUP}?${query}`, db, mount);

/** What every answer of the two routes carries, whatever its status. */
function expectAttribution(res: Response, version: string, allowOrigin = "*"): void {
  expect(res.headers.get("X-MeSH-Attribution")).toBe(MESH_ACKNOWLEDGMENT);
  expect(res.headers.get("X-MeSH-Version")).toBe(version);
  expect(res.headers.get("Link")).toBe(`<${MESH_TERMS_URL}>; rel="license"`);
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe(allowOrigin);
  const exposed = (res.headers.get("Access-Control-Expose-Headers") ?? "").split(",");
  for (const name of ["X-MeSH-Attribution", "X-MeSH-Version", "X-MeSH-Freshness", "Link"]) {
    expect(exposed).toContain(name);
  }
  // The global middleware's own exposed headers stay.
  expect(exposed).toContain("X-RateLimit-Limit");
  expect(res.headers.get("Set-Cookie")).toBeNull();
}

async function expectInvalid(query: string): Promise<string> {
  const res = await lookup(query);
  expect(res.status).toBe(400);
  expectAttribution(res, String(CURRENT_YEAR));
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-MeSH-Notice")).toBeNull();
  const body = (await res.json()) as { error: string; message: string };
  expect(body.error).toBe("invalid_request");
  return body.message;
}

/** `request`'s answer, with what it logged as an error kept from the test output. */
async function loggingErrors(
  request: () => Promise<Response>,
): Promise<{ res: Response; logged: string[] }> {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await request();
    return { res, logged: spy.mock.calls.map((args) => String(args[0])) };
  } finally {
    spy.mockRestore();
  }
}

/** A database error answered as an unavailable mirror, with an empty mirror's headers. */
async function expectUnreadable(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expectAttribution(res, "none");
  expect(res.headers.get("X-MeSH-Freshness")).toBe("empty");
  expect(res.headers.get("X-MeSH-Source-Last-Modified")).toBeNull();
  expect(res.headers.get("X-MeSH-Notice")).toBeNull();
  expect(res.headers.get("Retry-After")).toBe("3600");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(((await res.json()) as { error: string }).error).toBe("mirror_unavailable");
}

/** D1's own transient texts, as the D1 guard's tests use them. */
const D1_EXPORT = "D1_ERROR: Currently processing a long-running export.";
const D1_OVERLOADED = "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";

/**
 * `base`, a real Miniflare D1, refusing with D1's own `text` where a transient platform condition
 * would: every `batch` (the mirror-state read), or every run of the label-index statement (a
 * contains lookup). Everything else reaches the real database; a platform fault injected around the
 * real code path, as `d1-guard.test.ts` does.
 */
function transientD1(base: D1Database, text: string, at: "batch" | "label-index"): D1Database {
  const refusing = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement as object, {
      get(inner, key) {
        if (key === "bind") {
          return (...params: unknown[]) => refusing((inner as D1PreparedStatement).bind(...params));
        }
        if (key === "all" || key === "first" || key === "run" || key === "raw") {
          return async () => {
            throw new Error(text);
          };
        }
        const value = Reflect.get(inner, key);
        return typeof value === "function" ? value.bind(inner) : value;
      },
    }) as D1PreparedStatement;
  return new Proxy(base as object, {
    get(target, prop) {
      if (prop === "batch" && at === "batch") {
        return async () => {
          throw new Error(text);
        };
      }
      if (prop === "prepare" && at === "label-index") {
        return (sql: string) => {
          const statement = (target as D1Database).prepare(sql);
          return sql.includes("mesh_label_fts MATCH") ? refusing(statement) : statement;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}

/** `request`'s answer and the server-error records it left. */
async function recordingErrors(
  db: D1Database,
  path: string,
): Promise<{ res: Response; reasons: unknown[] }> {
  __resetServerErrorCapForTests();
  const points: AnalyticsEngineDataPoint[] = [];
  const recorder = {
    writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
      if (point) points.push(point);
    },
  } as AnalyticsEngineDataset;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { res } = await loggingErrors(() =>
      call(path, db, "", FOREIGN_ORIGIN, { ANALYTICS_ERRORS: recorder }),
    );
    return { res, reasons: points.map((p) => p.blobs?.[6]) };
  } finally {
    warn.mockRestore();
  }
}

const uis = async (res: Response) =>
  ((await res.json()) as { resource: string }[]).map((d) => d.resource.split("/").pop());

describe("GET /mesh/lookup/descriptor", () => {
  test("an exact label answers exactly NLM's recorded body, attributed and current", async () => {
    const res = await lookup("label=electroencephalography&match=exact&limit=1");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(NLM_EEG_BODY);
    expectAttribution(res, String(CURRENT_YEAR));
    expect(res.headers.get("X-MeSH-Freshness")).toBe("current");
    expect(res.headers.get("X-MeSH-Source-Last-Modified")).toBe(LAST_MODIFIED);
    expect(res.headers.get("X-MeSH-Notice")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    // The global limiter counted it in the anonymous bucket.
    expect(res.headers.get("X-RateLimit-Limit")).not.toBeNull();
    expect(res.headers.get("X-RateLimit-Bucket")).toBe("ip");
  });

  test("match defaults to exact", async () => {
    const res = await lookup("label=Electroencephalography");
    expect(await res.text()).toBe(NLM_EEG_BODY);
  });

  test("an entry term is not a label: EEG answers [] as NLM does", async () => {
    const res = await lookup("label=EEG");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expectAttribution(res, String(CURRENT_YEAR));
  });

  test("contains lists labels holding the term, shortest first", async () => {
    expect(await uis(await lookup("match=contains&label=encephalog"))).toEqual([
      "D004569",
      "D015225",
    ]);
  });

  test("startswith lists labels by prefix", async () => {
    expect(await uis(await lookup("match=startswith&label=evoked"))).toEqual(["D005074"]);
  });

  test("limit cuts the list", async () => {
    expect(await uis(await lookup("match=contains&label=encephalog&limit=1"))).toEqual(["D004569"]);
  });

  test("year=current and the served year answer", async () => {
    for (const year of ["current", String(CURRENT_YEAR)]) {
      const res = await lookup(`label=electroencephalography&year=${year}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(NLM_EEG_BODY);
    }
  });

  test("each invalid parameter is refused with the attribution and the reason", async () => {
    expect(await expectInvalid("match=contains&label=ab")).toContain("at least 3");
    expect(await expectInvalid("match=startswith&label=ab")).toContain("at least 3");
    expect(await expectInvalid("label=eeg&limit=0")).toContain("limit");
    expect(await expectInvalid("label=eeg&limit=51")).toContain("limit");
    expect(await expectInvalid("label=eeg&limit=2.5")).toContain("limit");
    expect(await expectInvalid("label=eeg&match=fuzzy")).toContain("match");
    expect(await expectInvalid("match=exact")).toContain("label");
    expect(await expectInvalid("label=%20%20")).toContain("label");
    expect(await expectInvalid(`label=${"a".repeat(501)}`)).toContain("500");
    expect(await expectInvalid("label=eeg&year=2019")).toContain("year");
  });

  test("a label of exactly 500 characters after trimming is accepted", async () => {
    const res = await lookup(`label=%20${"a".repeat(500)}%20`);
    expect(res.status).toBe(200);
  });

  test("an empty mirror answers 503 with Retry-After and version none", async () => {
    const res = await lookup("label=electroencephalography", emptyDb);
    expect(res.status).toBe(503);
    expectAttribution(res, "none");
    expect(res.headers.get("X-MeSH-Freshness")).toBe("empty");
    expect(res.headers.get("Retry-After")).toBe("3600");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-MeSH-Notice")).toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe("mirror_unavailable");
  });

  test("an unreadable mirror state answers 503 unavailable, attributed as empty", async () => {
    __resetServerErrorCapForTests();
    const points: AnalyticsEngineDataPoint[] = [];
    const recorder = {
      writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
        if (point) points.push(point);
      },
    } as AnalyticsEngineDataset;
    const { res, logged } = await loggingErrors(() =>
      call(`${LOOKUP}?label=electroencephalography`, stateBrokenDb, "", FOREIGN_ORIGIN, {
        ANALYTICS_ERRORS: recorder,
      }),
    );
    await expectUnreadable(res);
    expect(logged).toEqual(["[mesh] reading the mirror state failed:"]);
    // The failure is recorded by its exception class (D1's error is a plain `Error`), not as
    // `unclassified`, and the internal reason header never leaves.
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(points).toHaveLength(1);
    expect(points[0]?.blobs?.[6]).toBe("exception:Error");
  });

  test("a failing lookup answers 503 unavailable, attributed as empty, never a miss", async () => {
    // The state reads (exact lookups still work); only the dropped label index fails.
    expect((await lookup("label=electroencephalography", searchBrokenDb)).status).toBe(200);
    const { res, logged } = await loggingErrors(() =>
      lookup("match=contains&label=encephalog", searchBrokenDb),
    );
    await expectUnreadable(res);
    expect(logged).toEqual(["[mesh] the descriptor lookup failed:"]);
  });

  test("an overloaded D1 answers the guard's Retry-After and is recorded as d1-overloaded", async () => {
    const { res, reasons } = await recordingErrors(
      transientD1(currentDb, D1_OVERLOADED, "batch"),
      `${LOOKUP}?label=electroencephalography`,
    );
    expect(res.status).toBe(503);
    expectAttribution(res, "none");
    // The guard's wait for an overload, not the hour an empty mirror asks for.
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe("mirror_unavailable");
    expect(reasons).toEqual(["d1-overloaded"]);
  });

  test("a lookup refused by an export answers the guard's Retry-After as d1-export", async () => {
    // The guard retries the read within the request's budget; its sleeps return at once here.
    __setD1GuardTimingForTests({ sleep: async () => {}, random: () => 0 });
    try {
      const { res, reasons } = await recordingErrors(
        transientD1(currentDb, D1_EXPORT, "label-index"),
        `${LOOKUP}?match=contains&label=encephalog`,
      );
      expect(res.status).toBe(503);
      expectAttribution(res, "none");
      expect(res.headers.get("Retry-After")).toBe("10");
      expect(((await res.json()) as { error: string }).error).toBe("mirror_unavailable");
      expect(reasons).toEqual(["d1-export"]);
    } finally {
      __setD1GuardTimingForTests();
    }
  });

  test("year is judged against the served release's year, not the clock's", async () => {
    const served = await lookup(`label=electroencephalography&year=${STALE_YEAR}`, staleDb);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(NLM_EEG_BODY);
    const thisYear = await lookup(`label=electroencephalography&year=${CURRENT_YEAR}`, staleDb);
    expect(thisYear.status).toBe(400);
    expectAttribution(thisYear, String(STALE_YEAR));
    expect(((await thisYear.json()) as { message: string }).message).toContain("year");
  });

  test("a NEMAR page keeps its reflected origin, with the attribution exposed", async () => {
    const res = await call(
      `${LOOKUP}?label=electroencephalography`,
      currentDb,
      "",
      "https://nemar.org",
    );
    expect(res.status).toBe(200);
    expectAttribution(res, String(CURRENT_YEAR), "https://nemar.org");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  });

  test("a stale release still answers, with the notice", async () => {
    const res = await lookup("label=electroencephalography", staleDb);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(NLM_EEG_BODY);
    expectAttribution(res, String(STALE_YEAR));
    expect(res.headers.get("X-MeSH-Freshness")).toBe("stale");
    expect(res.headers.get("X-MeSH-Notice")).toBe(MESH_STALE_NOTICE);
  });

  test("the /nemar mount answers the same", async () => {
    const res = await lookup(
      "label=electroencephalography&match=exact&limit=1",
      currentDb,
      "/nemar",
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(NLM_EEG_BODY);
    expectAttribution(res, String(CURRENT_YEAR));
  });
});

describe("GET /mesh", () => {
  test("a served release is described with its attribution", async () => {
    const res = await call("/mesh");
    expect(res.status).toBe(200);
    expectAttribution(res, String(CURRENT_YEAR));
    expect(res.headers.get("X-MeSH-Notice")).toBeNull();
    const active = (await readMeshMirrorState(currentDb)).active;
    if (!active) throw new Error("the current release is not served");
    expect(await res.json()).toEqual({
      service: "NEMAR MeSH mirror",
      acknowledgment: MESH_ACKNOWLEDGMENT,
      terms_url: MESH_TERMS_URL,
      mesh_version: CURRENT_YEAR,
      source_url: sourceFor(CURRENT_YEAR).url,
      source_last_modified: LAST_MODIFIED,
      loaded_at: active.activatedAt,
      descriptor_count: (await meshFixtureRecords()).length,
      term_count: active.termCount,
      freshness: "current",
      endpoints: { lookup_descriptor: LOOKUP },
    });
  });

  test("a stale release carries the notice in the body and the headers", async () => {
    const res = await call("/mesh", staleDb);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.freshness).toBe("stale");
    expect(body.notice).toBe(MESH_STALE_NOTICE);
    expect(res.headers.get("X-MeSH-Notice")).toBe(MESH_STALE_NOTICE);
  });

  test("an empty mirror still answers 200, with null version fields", async () => {
    const res = await call("/mesh", emptyDb);
    expect(res.status).toBe(200);
    expectAttribution(res, "none");
    expect(res.headers.get("X-MeSH-Notice")).toBeNull();
    expect(await res.json()).toEqual({
      service: "NEMAR MeSH mirror",
      acknowledgment: MESH_ACKNOWLEDGMENT,
      terms_url: MESH_TERMS_URL,
      mesh_version: null,
      source_url: null,
      source_last_modified: null,
      loaded_at: null,
      descriptor_count: null,
      term_count: null,
      freshness: "empty",
      endpoints: { lookup_descriptor: LOOKUP },
    });
  });
});

describe("GET /mesh on an unreadable mirror", () => {
  test("answers 503 unavailable, attributed as empty", async () => {
    const { res, logged } = await loggingErrors(() => call("/mesh", stateBrokenDb));
    await expectUnreadable(res);
    expect(logged).toEqual(["[mesh] reading the mirror state failed:"]);
  });
});

describe("the answers match the documented schemas", () => {
  test("a lookup, an error, and the service description parse strictly", async () => {
    const strictHits = meshLookupResponseSchema.element.strict().array();
    expect(
      strictHits.safeParse(await (await lookup("match=contains&label=encephalog")).json()).success,
    ).toBe(true);
    for (const res of [await lookup("label=eeg&limit=0"), await lookup("label=eeg", emptyDb)]) {
      expect(meshErrorSchema.strict().safeParse(await res.json()).success).toBe(true);
    }
    for (const db of [currentDb, staleDb, emptyDb]) {
      const body = await (await call("/mesh", db)).json();
      expect(meshServiceSchema.strict().safeParse(body).success).toBe(true);
    }
  });
});

describe("discovery", () => {
  test("the served OpenAPI document holds both routes", async () => {
    const res = await call("/openapi.json");
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining(["/mesh", "/mesh/lookup/descriptor"]),
    );
  });

  test("GET / names the mesh endpoints", async () => {
    const body = (await (await call("/")).json()) as { endpoints: Record<string, string> };
    expect(body.endpoints.mesh).toBe("/mesh/*");
  });
});
