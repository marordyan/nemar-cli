/**
 * The backend contract, `nemar-backend` 1.0.0 (ADR 0197), read as a client reads it.
 *
 * ONE TABLE judges the parser and the JSON Schema together: each row is a descriptor that passes with
 * one change, what `parseBackendDescriptor` says of it, and what Ajv says of it by the schema a third
 * party validates with. The two agree on every row but those marked `schema:`, which are the three
 * differences the contract states (an unknown top-level key, an unknown word, and two query parameters
 * of one name). Then the functions that decide which backend to ask for an id, build a dataset's
 * current manifest address and follow the catalog list.
 *
 * nemar-api's own descriptor, served by the real Worker, is `backend/test/backend-descriptor.test.ts`;
 * `host-b` here is a descriptor of the authenticated data host's shape (ADR 0114), under a neutral name.
 *
 * CI TIER: unit-pure. Offline: it reads the module and the schema from disk.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020";
import ts from "typescript";
import {
  BACKEND_AUTH_METHODS,
  BACKEND_CAPABILITIES,
  BACKEND_CONTRACT_MAJOR,
  BACKEND_CONTRACT_NAME,
  BACKEND_CONTRACT_VERSION,
  BACKEND_DESCRIPTOR_REFUSALS,
  type BackendDescriptor,
  type BackendDescriptorRefusal,
  type BackendPath,
  catalogListPath,
  currentManifestPath,
  expandBackendRoute,
  matchesDatasetId,
  parseBackendDescriptor,
  readCatalogListPage,
  resolveJsonPointer,
  unsupportedContractSentence,
} from "../shared/contract/backend";
import descriptorSchema from "../shared/contract/backend-descriptor.schema.json";

const MODULE = join(import.meta.dir, "../shared/contract/backend.ts");

/** A JSON object a test changes one part of. */
type Json = Record<string, unknown>;

/** A backend that serves everything on its own origin behind sign-in, its list paged by a cursor. */
const HOST_B: Json = {
  contract: BACKEND_CONTRACT_NAME,
  contract_version: BACKEND_CONTRACT_VERSION,
  name: "host-b",
  api_version: "2.4.0",
  openapi: { path: "/api/openapi.json", auth: "required" },
  auth: { methods: ["api_key", "session"] },
  datasets: {
    ids: { prefix_lengths: [2, 3], excluded_prefixes: ["nm", "xx", "on", "ds"], digits: 6 },
    list: {
      items: "/datasets",
      id: "/id",
      name: "/name",
      paging: {
        style: "cursor",
        param: "cursor",
        next: "/nextCursor",
        limit: { param: "limit", max: 200 },
      },
    },
  },
  capabilities: ["catalog", "git", "objects", "manifest"],
  routes: {
    catalog_list: "/api/datasets",
    catalog_item: "/api/datasets/{id}",
    manifest: "/api/datasets/{id}/manifest?ref={ref}",
    git: "/git/{id}.git",
    objects: "/o/{id}/{key}",
    files: "/f/{id}/{ref}/{path}",
  },
  agreements: [],
};

/** A backend whose catalog item names the ref its manifest is asked at, its list paged by an offset. */
const HOST_C: Json = {
  ...HOST_B,
  name: "host-c",
  openapi: { path: "/openapi.json", auth: "none" },
  datasets: {
    ids: { prefixes: ["hc", "hcx"], digits: 6 },
    list: {
      items: "/datasets",
      id: "/dataset_id",
      name: "/name",
      paging: { style: "offset", param: "offset" },
    },
    current_ref: "/dataset/latest_version",
  },
  capabilities: ["catalog", "manifest"],
  routes: {
    catalog_list: "/datasets",
    catalog_item: "/datasets/{id}",
    manifest: "/data/{id}/{ref}/manifest.json",
  },
};

const validBySchema = new Ajv2020({
  strict: true,
  strictRequired: false,
  strictTypes: false,
}).compile(descriptorSchema);

function parsed(value: unknown): BackendDescriptor {
  const result = parseBackendDescriptor(value);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.descriptor;
}

/** The object at a path of keys, to change in place. */
function at(document: Json, path: string): Json {
  let current = document;
  for (const key of path === "" ? [] : path.split(".")) current = current[key] as Json;
  return current;
}

const ABSENT = Symbol("absent");

/** A copy of host-b (or `base`) with the members at dotted paths set, or removed with ABSENT. */
function withParts(parts: Record<string, unknown>, base: Json = HOST_B): Json {
  const copy = structuredClone(base);
  for (const [path, value] of Object.entries(parts)) {
    const cut = path.lastIndexOf(".");
    const parent = at(copy, cut === -1 ? "" : path.slice(0, cut));
    const key = path.slice(cut + 1);
    if (value === ABSENT) delete parent[key];
    else parent[key] = value;
  }
  return copy;
}

interface Row {
  readonly what: string;
  readonly document: unknown;
  /** The reason the parser refuses it for, or "ok". */
  readonly parser: BackendDescriptorRefusal | "ok";
  /** The schema's verdict, only where it is not the parser's. */
  readonly schema?: boolean;
}

/** Rows of one part: the value put there, and the verdict on it. */
const rows = (
  path: string,
  parser: Row["parser"],
  values: Record<string, unknown>,
  base?: Json,
): Row[] =>
  Object.entries(values).map(([what, value]) => ({
    what: `${path}: ${what}`,
    document: withParts({ [path]: value }, base),
    parser,
  }));

const letters = (count: number): string[] =>
  Array.from({ length: count }, (_, n) =>
    String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26)),
  );
const LONG_POINTER = `/${"a".repeat(255)}`;
const LONG_PATH = `/${"a".repeat(255)}`;
const MARKS = "/a!$&'()*+,;=:@b-._~/..c/.d/e..";
const LIMIT = "datasets.list.paging.limit";
const only = (capability: string, routes: Json): Json =>
  withParts({ capabilities: [capability], routes, "datasets.list": ABSENT });

const TABLE: readonly Row[] = [
  { what: "the authenticated data host's shape", document: HOST_B, parser: "ok" },
  { what: "a backend whose item names the manifest's ref", document: HOST_C, parser: "ok" },
  { what: "null", document: null, parser: "not_object" },
  { what: "an array", document: [HOST_B], parser: "not_object" },
  { what: "a string", document: JSON.stringify(HOST_B), parser: "not_object" },
  ...Object.keys(HOST_B).map(
    (key): Row => ({
      what: `no ${key}`,
      document: withParts({ [key]: ABSENT }),
      parser: "missing_key",
    }),
  ),
  ...rows("contract", "wrong_contract", { "another name": "nemar-frontend", "a number": 1 }),
  ...rows("contract_version", "ok", {
    "a newer minor": "1.7.0",
    "64 characters": `1.${"9".repeat(60)}.0`,
  }),
  ...rows("contract_version", "invalid_contract_version", {
    "two numbers": "1.0",
    "a pre-release": "1.0.0-rc1",
    "a number": 1,
    "a line feed at the end": "1.0.0\n",
    "65 characters": `1.${"9".repeat(61)}.0`,
  }),
  ...rows("contract_version", "unsupported_contract", { "major 2": "2.0.0", "major 0": "0.9.0" }),
  ...rows("name", "ok", { "one letter": "b", "32 characters": "b".repeat(32) }),
  ...rows("name", "invalid_name", {
    capitals: "Host-B",
    "33 characters": "b".repeat(33),
    "a line feed at the end": "host-b\n",
    "a digit first": "2host",
    empty: "",
  }),
  ...rows("api_version", "ok", {
    "a pre-release": "0.11.0-dev5",
    "a pre-release of two parts": "1.0.0-rc.1",
    "64 characters": `1.0.0-${"a".repeat(58)}`,
  }),
  ...rows("api_version", "invalid_api_version", {
    "two numbers": "2.4",
    "a v": "v2.4.0",
    "an empty pre-release": "2.4.0-",
    "build metadata": "2.4.0+5",
    "65 characters": `1.0.0-${"a".repeat(59)}`,
  }),
  ...rows("openapi", "invalid_openapi", { "a path alone": "/openapi.json", empty: {} }),
  ...rows("openapi.path", "ok", {
    "every mark a path may hold": MARKS,
    "256 characters": LONG_PATH,
  }),
  ...rows("openapi.path", "invalid_openapi", {
    "an absolute address": "https://host-b.example/openapi.json",
    "a placeholder": "/{id}/openapi.json",
    "a % escape": "/open%61pi.json",
    "a segment ..": "/api/../openapi.json",
    "a query": "/openapi.json?v=1",
    "257 characters": `${LONG_PATH}a`,
  }),
  ...rows("openapi.auth", "invalid_openapi", { "another word": "optional", absent: ABSENT }),
  ...rows("auth", "invalid_auth", { "a list": ["api_key"], "no methods": {} }),
  ...rows("auth.methods", "ok", { "one of the two": ["session"] }),
  ...rows("auth.methods", "invalid_auth", {
    empty: [],
    "a word twice": ["session", "session"],
    "an unknown word twice": ["session", "passkey", "passkey"],
    "a number": ["api_key", 1],
    "a string": "api_key",
  }),
  ...rows("datasets", "invalid_datasets", { "a list": [], null: null }),

  // Which ids may be the backend's.
  ...rows("datasets.ids", "ok", {
    "prefixes, at the least": { prefixes: ["a"], digits: 1 },
    "prefixes, at the most": { prefixes: [...letters(63), "abcdefgh"], digits: 12 },
    "lengths, at the least": { prefix_lengths: [1], digits: 1 },
    "lengths, at the most": {
      prefix_lengths: [1, 2, 3, 4, 5, 6, 7, 8],
      excluded_prefixes: [...letters(63), "abcdefgh"],
      digits: 12,
    },
    "nothing excluded": { prefix_lengths: [2], excluded_prefixes: [], digits: 6 },
    "a key it does not know": { prefixes: ["hb"], digits: 6, checksum: "luhn" },
  }),
  ...rows("datasets.ids", "invalid_ids", {
    absent: ABSENT,
    "a pattern": "^hb[0-9]{6}$",
    null: null,
    "neither form": { digits: 6 },
    "both forms": { prefixes: ["hb"], prefix_lengths: [2], digits: 6 },
    "both forms, with an exclusion": {
      prefixes: ["hb"],
      prefix_lengths: [2],
      excluded_prefixes: ["nm"],
      digits: 6,
    },
    "an exclusion beside prefixes": { prefixes: ["hb"], excluded_prefixes: ["nm"], digits: 6 },
    "an exclusion alone": { excluded_prefixes: ["nm"], digits: 6 },
    "a null beside prefixes": { prefixes: ["hb"], prefix_lengths: null, digits: 6 },
    "no prefix": { prefixes: [], digits: 6 },
    "65 prefixes": { prefixes: letters(65), digits: 6 },
    "a prefix twice": { prefixes: ["hb", "hb"], digits: 6 },
    "an empty prefix": { prefixes: [""], digits: 6 },
    "a prefix of 9 letters": { prefixes: ["abcdefghi"], digits: 6 },
    "a prefix in capitals": { prefixes: ["HB"], digits: 6 },
    "a prefix with a digit": { prefixes: ["h1"], digits: 6 },
    "a prefix that is not ASCII": { prefixes: ["hé"], digits: 6 },
    "a prefix with a line feed": { prefixes: ["hb\n"], digits: 6 },
    "prefixes that are a string": { prefixes: "hb", digits: 6 },
    "no length": { prefix_lengths: [], digits: 6 },
    "9 lengths": { prefix_lengths: [1, 2, 3, 4, 5, 6, 7, 8, 8], digits: 6 },
    "a length twice": { prefix_lengths: [2, 2], digits: 6 },
    "a length of 0": { prefix_lengths: [0], digits: 6 },
    "a length of 9": { prefix_lengths: [9], digits: 6 },
    "half a length": { prefix_lengths: [2.5], digits: 6 },
    "a length in text": { prefix_lengths: ["2"], digits: 6 },
    "65 exclusions": { prefix_lengths: [2], excluded_prefixes: letters(65), digits: 6 },
    "an exclusion twice": { prefix_lengths: [2], excluded_prefixes: ["nm", "nm"], digits: 6 },
    "an exclusion of 9 letters": {
      prefix_lengths: [2],
      excluded_prefixes: ["abcdefghi"],
      digits: 6,
    },
    "an exclusion that is null": { prefix_lengths: [2], excluded_prefixes: null, digits: 6 },
    "no digits": { prefixes: ["hb"] },
    "0 digits": { prefixes: ["hb"], digits: 0 },
    "13 digits": { prefixes: ["hb"], digits: 13 },
    "half a digit": { prefixes: ["hb"], digits: 5.5 },
    "digits in text": { prefixes: ["hb"], digits: "6" },
  }),

  // How the catalog list reads.
  ...["items", "id", "name"].flatMap((key) => [
    ...rows(`datasets.list.${key}`, "ok", {
      "256 characters": LONG_POINTER,
      "both escapes": "/~0~1",
    }),
    ...rows(`datasets.list.${key}`, "invalid_datasets", {
      absent: ABSENT,
      "no slash": "datasets",
      "not a string": 0,
      "an escape that is none": "/a~2",
      "not ASCII": "/é",
      "a control character": "/a\n",
      "257 characters": `${LONG_POINTER}a`,
    }),
  ]),
  ...rows("datasets.list", "invalid_datasets", { null: null, "a list": [] }),
  ...rows("datasets.list.paging", "ok", {
    none: { style: "none" },
    offset: { style: "offset", param: "offset" },
    cursor: { style: "cursor", param: "cursor", next: "/next" },
    "a parameter of 64 characters": { style: "offset", param: "p".repeat(64) },
    "a page size beside offset": { style: "offset", param: "o", limit: { param: "l", max: 1 } },
  }),
  ...rows("datasets.list.paging", "invalid_datasets", {
    absent: ABSENT,
    "a style it does not know": { style: "page", param: "p", next: "/next" },
    "no style": {},
    "no style, with a parameter": { param: "offset" },
    "an offset with no parameter": { style: "offset" },
    "a page size with no maximum beside offset": {
      style: "offset",
      param: "offset",
      limit: { param: "limit" },
    },
    "a cursor with no parameter": { style: "cursor", next: "/next" },
    "a cursor that does not say where it is": { style: "cursor", param: "cursor" },
    "a cursor whose place is no pointer": { style: "cursor", param: "cursor", next: "next" },
    "a parameter that would add a second one": { style: "offset", param: "a=1&b" },
    "a parameter of 65 characters": { style: "offset", param: "p".repeat(65) },
    "a page size beside none": { style: "none", limit: { param: "limit", max: 10 } },
  }),
  ...rows(LIMIT, "ok", {
    "at the most": { param: "size", max: 1000 },
    "a key it does not know": { param: "limit", max: 200, default: 50 },
  }),
  ...rows(LIMIT, "invalid_datasets", {
    "a number": 200,
    null: null,
    "no maximum": { param: "limit" },
    "no parameter": { max: 200 },
    "a parameter that would add a second one": { param: "a&b", max: 200 },
    "a maximum of 0": { param: "limit", max: 0 },
    "a maximum of 1001": { param: "limit", max: 1001 },
    "half an entry": { param: "limit", max: 1.5 },
    "a maximum in text": { param: "limit", max: "200" },
  }),
  {
    what: "one parameter for the page size and the cursor (a schema cannot compare them)",
    document: withParts({ [LIMIT]: { param: "cursor", max: 200 } }),
    parser: "invalid_datasets",
    schema: true,
  },

  // The manifest's ref.
  ...rows("datasets.current_ref", "ok", { "with the ref in the query": "/dataset/ref" }),
  ...rows("datasets.current_ref", "invalid_datasets", {
    "not a pointer": "dataset.ref",
    null: null,
  }),
  ...rows(
    "datasets.current_ref",
    "mismatched_datasets",
    { "absent, the ref in the path": ABSENT },
    HOST_C,
  ),
  {
    what: "current_ref with a manifest route that has no ref",
    document: withParts({ "routes.manifest": "/data/{id}/manifest.json" }, HOST_C),
    parser: "mismatched_datasets",
  },
  ...rows("datasets.list", "mismatched_datasets", { "absent, with a catalog": ABSENT }),

  // Capabilities.
  ...rows("capabilities", "invalid_capabilities", {
    "an object": {},
    "a word twice": ["catalog", "git", "objects", "manifest", "git"],
    "an unknown word twice": ["catalog", "git", "objects", "manifest", "teleport", "teleport"],
    "a number": ["catalog", "git", "objects", "manifest", 1],
  }),
  ...rows("capabilities", "ok", {
    "one that has no route in this version": ["catalog", "git", "objects", "manifest", "groups"],
  }),
  {
    what: "a backend that declares nothing",
    document: withParts({ capabilities: [], routes: {} }),
    parser: "ok",
  },

  // Every route of every capability, missing and undeclared.
  ...rows("routes", "invalid_routes", { "a list": [], null: null }),
  ...["catalog_list", "catalog_item", "manifest", "git", "objects"].flatMap((route) =>
    rows(`routes.${route}`, "missing_route", { "absent, its capability declared": ABSENT }),
  ),
  ...(["catalog_list", "catalog_item", "manifest", "git", "objects"] as const).map(
    (route): Row => ({
      what: `routes.${route}: given, its capability not declared`,
      document: withParts({
        capabilities: [],
        routes: { [route]: at(HOST_B, "routes")[route] },
      }),
      parser: "undeclared_route",
    }),
  ),
  {
    what: "routes.files: given, with neither objects nor manifest",
    document: only("git", { git: "/git/{id}.git", files: "/f/{id}/{ref}/{path}" }),
    parser: "undeclared_route",
  },
  {
    what: "routes.files: with objects alone",
    document: only("objects", { objects: "/o/{id}/{key}", files: "/f/{id}/{ref}/{path}" }),
    parser: "ok",
  },
  {
    what: "routes.files: with manifest alone",
    document: only("manifest", { manifest: "/m/{id}", files: "/f/{id}/{ref}/{path}" }),
    parser: "ok",
  },
  ...rows("routes.files", "ok", { absent: ABSENT }),

  // Templates. The rules every route shares, on each of them.
  ...Object.entries(at(HOST_B, "routes")).flatMap(([route, template]) =>
    rows(`routes.${route}`, "invalid_route", {
      "another host's, by // first": `/${template}`,
      "a segment .. first": `/..${template}`,
      "a % escape first": `/%2e${template}`,
    }),
  ),
  ...rows("routes.catalog_list", "ok", {
    "every mark a path may hold": MARKS,
    "the root": "/",
    "256 characters": LONG_PATH,
  }),
  ...rows("routes.catalog_list", "invalid_route", {
    "an absolute address": "https://evil.example/datasets",
    "// first": "//evil.example/datasets",
    "// inside": "/api//datasets",
    "no slash first": "api/datasets",
    "a backslash": "/\\evil.example",
    "a tab": "/\t/evil.example",
    "a fragment": "/api/datasets#all",
    "a % escape": "/api/data%73ets",
    "a . segment, escaped": "/api/%2e%2e/datasets",
    "a segment .": "/api/./datasets",
    "a segment ..": "/api/../datasets",
    "a segment .. at the end": "/api/..",
    "not ASCII": "/données",
    "a line feed at the end": "/datasets\n",
    null: null,
    empty: "",
    "257 characters": `${LONG_PATH}a`,
    "a placeholder": "/api/{id}",
    "a query": "/api/datasets?all=1",
  }),
  ...rows("routes.catalog_item", "invalid_route", {
    "a placeholder outside the four": "/api/datasets/{id}/{user}",
    "a placeholder another route takes": "/api/datasets/{id}/{key}",
    "no {id}": "/api/datasets/1",
    "a brace alone": "/api/datasets/{id}/{",
  }),
  ...rows("routes.git", "invalid_route", {
    "no {id}": "/git/repository.git",
    "{id} twice": "/git/{id}/{id}.git",
    "the ref query": "/git/{id}.git?ref={ref}",
  }),
  ...rows("routes.manifest", "ok", {
    "no ref at all": "/api/datasets/{id}/manifest",
    "256 characters": `/${"a".repeat(240)}/{id}?ref={ref}`,
  }),
  ...rows("routes.manifest", "invalid_route", {
    "257 characters": `/${"a".repeat(241)}/{id}?ref={ref}`,
    "no {id}": "/api/manifest?ref={ref}",
    "another query": "/api/datasets/{id}/manifest?at={ref}",
    "more after the query": "/api/datasets/{id}/manifest?ref={ref}&all=1",
    "the ref twice": "/m/{id}/{ref}?ref={ref}",
    "a segment .. before the query": "/m/{id}/..?ref={ref}",
    "a {key}": "/m/{id}/{key}?ref={ref}",
    "a {path}": "/m/{id}/{path}?ref={ref}",
  }),
  ...rows("routes.objects", "invalid_route", {
    "no {key}": "/o/{id}",
    "no {id}": "/o/{key}",
    "a {ref}": "/o/{id}/{ref}/{key}",
    "the ref query": "/o/{id}/{key}?ref={ref}",
  }),
  ...rows("routes.files", "invalid_route", {
    "no {id}": "/f/{ref}/{path}",
    "no {ref}": "/f/{id}/{path}",
    "no {path}": "/f/{id}/{ref}",
    "a {key}": "/f/{id}/{ref}/{key}/{path}",
    "its ref in the query": "/f/{id}/{path}?ref={ref}",
  }),

  // Agreements.
  ...rows("agreements", "ok", {
    "one of 128 characters": ["d".repeat(128)],
    "32 of them": letters(32),
  }),
  ...rows("agreements", "invalid_agreements", {
    null: null,
    "one with a space": ["dua 1"],
    "an empty one": [""],
    "one that is not ASCII": ["accord-é"],
    "one twice": ["dua", "dua"],
    "one of 129 characters": ["d".repeat(129)],
    "33 of them": letters(33),
    "a number": [1],
  }),

  // What a newer minor adds: the parser ignores it, and the schema judges its own version.
  {
    what: "an unknown top-level key",
    document: { ...HOST_B, quotas: 1 },
    parser: "ok",
    schema: false,
  },
  {
    what: "an unknown capability with a route of its own",
    document: withParts({
      capabilities: ["catalog", "git", "objects", "manifest", "teleport"],
      "routes.teleport_pad": "https://not.checked.example/{pad}",
    }),
    parser: "ok",
    schema: false,
  },
  {
    what: "an unknown auth method beside a known one",
    document: withParts({ "auth.methods": ["passkey", "api_key"] }),
    parser: "ok",
    schema: false,
  },
  {
    what: "only unknown auth methods",
    document: withParts({ "auth.methods": ["passkey"] }),
    parser: "ok",
    schema: false,
  },
  {
    what: "a known route whose capability is missing, beside an unknown capability",
    document: withParts({ capabilities: ["catalog", "objects", "manifest", "teleport"] }),
    parser: "undeclared_route",
  },
  {
    what: "unknown keys inside the objects and an unknown route name",
    document: withParts({
      contract_version: "1.7.0",
      "datasets.reserved": 7,
      "datasets.list.sort": "id",
      "openapi.format": "yaml",
      "auth.audience": "host-b",
      "routes.group_list": "https://not.checked.example/{group}",
    }),
    parser: "ok",
  },
];

describe("a descriptor, judged by the parser and by the schema", () => {
  test.each(TABLE.map((row) => ({ ...row })))("$what: $parser", ({ document, parser, schema }) => {
    const result = parseBackendDescriptor(document);
    expect(result.ok ? "ok" : result.reason).toBe(parser);
    expect(validBySchema(document), JSON.stringify(validBySchema.errors)).toBe(
      schema ?? parser === "ok",
    );
  });

  test("every reason the module names has a row, and no two rows have one name", () => {
    const covered = new Set(TABLE.map((row) => row.parser));
    expect(BACKEND_DESCRIPTOR_REFUSALS.filter((reason) => !covered.has(reason))).toEqual([]);
    expect(new Set(TABLE.map((row) => row.what)).size).toBe(TABLE.length);
  });

  test("the schema names the module's words, and no other", () => {
    const { properties } = descriptorSchema;
    expect(properties.capabilities.items.enum).toEqual([...BACKEND_CAPABILITIES]);
    expect(properties.auth.properties.methods.items.enum).toEqual([...BACKEND_AUTH_METHODS]);
    expect(properties.contract.const).toBe(BACKEND_CONTRACT_NAME);
    expect(BACKEND_CONTRACT_VERSION.split(".")[0]).toBe(String(BACKEND_CONTRACT_MAJOR));
  });
});

describe("what the parser returns", () => {
  test("a descriptor of this version, whole", () => {
    expect(parsed(HOST_B) as unknown).toEqual(HOST_B);
    expect(parsed(HOST_C) as unknown).toEqual(HOST_C);
  });

  test("of a newer minor's, what this version knows and nothing else", () => {
    const newer = withParts({
      contract_version: "1.7.0",
      quotas: { bytes: 1 },
      capabilities: ["teleport", "catalog", "git", "objects", "manifest"],
      "auth.methods": ["passkey", "session"],
      "datasets.reserved": 7,
      "datasets.ids.checksum": "luhn",
      "datasets.list.sort": "id",
      [`${LIMIT}.default`]: 50,
      "openapi.format": "yaml",
      "routes.teleport_pad": "https://not.checked.example/{pad}",
    });
    expect(parsed(newer) as unknown).toEqual(
      withParts({ contract_version: "1.7.0", "auth.methods": ["session"] }),
    );
  });

  test("no auth method at all when it knows none of them: the client has nothing to send", () => {
    expect(parsed(withParts({ "auth.methods": ["passkey", "mtls"] })).auth.methods).toEqual([]);
  });

  test("a member of the prototype is never read as a key of the descriptor", () => {
    const own = withParts({ agreements: ABSENT });
    const document = Object.assign(Object.create({ agreements: [] }), own);
    expect(parseBackendDescriptor(document)).toEqual({ ok: false, reason: "missing_key" });
  });

  test("another major's number, whatever else it holds, and the one sentence a client prints", () => {
    const result = parseBackendDescriptor({ contract: "nemar-backend", contract_version: "2.3.0" });
    expect(result).toEqual({ ok: false, reason: "unsupported_contract", major: 2 });
    const sentence = unsupportedContractSentence("host-b", "https://host-b.example", 2);
    for (const said of ["host-b", "https://host-b.example", "version 2", "version 1"]) {
      expect(sentence).toContain(said);
    }
    expect(sentence).not.toContain("\n");
    expect(sentence.match(/\.(?:\s|$)/g)).toHaveLength(1);
  });
});

describe("which ids may be a backend's", () => {
  const ids = (value: Json) => parsed(withParts({ "datasets.ids": value }));
  const NAMED = ids({ prefixes: ["hb", "hbx"], digits: 6 });
  const ANY = ids({
    prefix_lengths: [2, 3],
    excluded_prefixes: ["nm", "xx", "on", "ds"],
    digits: 6,
  });
  const NOT_EXCLUDED = ids({ prefix_lengths: [2], digits: 4 });

  const MATCHES: readonly (readonly [string, BackendDescriptor, string, boolean])[] = [
    ["a named prefix", NAMED, "hb000001", true],
    ["a longer named prefix", NAMED, "hbx999999", true],
    ["a prefix that is not named", NAMED, "hc000001", false],
    ["a named prefix with a letter more", NAMED, "hby000001", false],
    ["a named prefix with a letter less", NAMED, "h000001", false],
    ["any prefix of the lengths", ANY, "hb000001", true],
    ["any prefix of three letters", ANY, "abc000104", true],
    ["an excluded prefix", ANY, "nm000104", false],
    ["another excluded prefix", ANY, "on000117", false],
    ["nma, beside an excluded nm", ANY, "nma000104", true],
    ["a prefix of another length", ANY, "h000001", false],
    ["a prefix of four letters", ANY, "abcd000001", false],
    ["nothing excluded", NOT_EXCLUDED, "nm0001", true],
    ["a digit less", NAMED, "hb00001", false],
    ["a digit more", NAMED, "hb0000001", false],
    ["upper case", NAMED, "HB000001", false],
    ["one letter in upper case", NAMED, "hB000001", false],
    ["Arabic-Indic digits", NAMED, "hb٠٠٠٠٠١", false],
    ["full-width digits", NAMED, "hb００００01", false],
    ["a letter among the digits", NAMED, "hb00a001", false],
    ["a hyphen", NAMED, "hb-00001", false],
    ["a space before", NAMED, " hb000001", false],
    ["a line feed after", NAMED, "hb000001\n", false],
    ["a line feed for a digit", NAMED, "hb00001\n", false],
    ["digits alone", NAMED, "000001", false],
    ["letters alone", NAMED, "hb", false],
    ["an empty id", NAMED, "", false],
    ["a million letters", NAMED, "h".repeat(1_000_000), false],
    ["a million digits", ANY, `hb${"0".repeat(1_000_000)}`, false],
  ];

  test.each(MATCHES.map(([what, descriptor, id, match]) => ({ what, descriptor, id, match })))(
    "$what: $match",
    ({ descriptor, id, match }) => {
      expect(matchesDatasetId(descriptor, id)).toBe(match);
    },
  );
});

describe("a client builds the manifest address of a dataset's current state", () => {
  const item = { ok: true, dataset: { id: "hb000001", ref: "main" }, permission: "read" };

  test("with no current_ref, the route without its ref query is the current state", () => {
    expect(currentManifestPath(parsed(HOST_B), "hb000001", item)).toEqual({
      ok: true,
      path: "/api/datasets/hb000001/manifest",
    });
  });

  test("with current_ref, the catalog item names the ref, in the path or in the query", () => {
    const descriptor = parsed(HOST_C);
    const manifest = (latest_version: unknown) =>
      currentManifestPath(descriptor, "hc000104", { dataset: { latest_version } });
    expect(manifest("v1.1.1")).toEqual({ ok: true, path: "/data/hc000104/v1.1.1/manifest.json" });
    expect(manifest("release/2 b")).toEqual({
      ok: true,
      path: "/data/hc000104/release%2F2%20b/manifest.json",
    });
    const longest = "r".repeat(1024);
    expect(manifest(longest)).toEqual({
      ok: true,
      path: `/data/hc000104/${longest}/manifest.json`,
    });
    const inQuery = parsed(withParts({ "datasets.current_ref": "/dataset/ref" }));
    expect(currentManifestPath(inQuery, "hb000001", item)).toEqual({
      ok: true,
      path: "/api/datasets/hb000001/manifest?ref=main",
    });
  });

  test("an item that names no ref, one too long, or one that would move the path has no current state", () => {
    const descriptor = parsed(HOST_C);
    for (const none of [null, undefined, "", ".", "..", 3, "\ud800", "r".repeat(1025)]) {
      expect(
        currentManifestPath(descriptor, "hc000104", { dataset: { latest_version: none } }),
        JSON.stringify(none),
      ).toEqual({ ok: false, reason: "no_current_ref" });
    }
    expect(currentManifestPath(descriptor, "hc000104", null)).toEqual({
      ok: false,
      reason: "no_current_ref",
    });
  });

  test("an id of another backend and a backend with no manifest are refused", () => {
    expect(currentManifestPath(parsed(HOST_B), "nm000104", item)).toEqual({
      ok: false,
      reason: "invalid_id",
    });
    const gitOnly = parsed(only("git", { git: "/git/{id}.git" }));
    expect(currentManifestPath(gitOnly, "hb000001", item)).toEqual({
      ok: false,
      reason: "no_manifest",
    });
  });
});

describe("a route's placeholders are filled as data, never as path", () => {
  const route = (name: string) => at(HOST_B, "routes")[name] as BackendPath;

  test("each value is percent-encoded, and only the slashes of a path are kept", () => {
    expect(expandBackendRoute(route("git"), { id: "hb000001" })).toBe("/git/hb000001.git");
    expect(
      expandBackendRoute(route("objects"), { id: "hb000001", key: "SHA256E-s1--ab.set" }),
    ).toBe("/o/hb000001/SHA256E-s1--ab.set");
    expect(expandBackendRoute(route("objects"), { id: "hb000001", key: "a/../b?c#d%2e" })).toBe(
      "/o/hb000001/a%2F..%2Fb%3Fc%23d%252e",
    );
    expect(
      expandBackendRoute(route("files"), { id: "hb000001", ref: "abc", path: "sub-01/a b.json" }),
    ).toBe("/f/hb000001/abc/sub-01/a%20b.json");
    expect(expandBackendRoute(route("manifest"), { id: "hb000001", ref: "a&b=c" })).toBe(
      "/api/datasets/hb000001/manifest?ref=a%26b%3Dc",
    );
    expect(expandBackendRoute("/", {})).toBe("/");
  });

  test("a value that is missing, or that would move the path, gives no address", () => {
    expect(expandBackendRoute(route("objects"), { id: "hb000001" })).toBeNull();
    expect(expandBackendRoute(route("git"), { id: ".." })).toBeNull();
    for (const ref of ["", "\ud800"]) {
      expect(expandBackendRoute(route("manifest"), { id: "hb000001", ref })).toBeNull();
    }
    for (const path of ["", "/etc/passwd", "a//b", "a/../b", "./a", "a/\udc00"]) {
      expect(
        expandBackendRoute(route("files"), { id: "hb000001", ref: "abc", path }),
        JSON.stringify(path),
      ).toBeNull();
    }
  });
});

describe("a client reads the catalog list as the descriptor says", () => {
  const OFFSET = parsed(HOST_C);
  const OFFSET_LIMITED = parsed(withParts({ [LIMIT]: { param: "limit", max: 200 } }, HOST_C));
  const CURSOR = parsed(HOST_B);
  const CURSOR_PLAIN = parsed(withParts({ [LIMIT]: ABSENT }));
  const one = { id: "hb000001", name: "Oddball", permission: "read" };
  const nextOf = (page: ReturnType<typeof readCatalogListPage>) => (page.ok ? page.next : page);

  test("the first page asks for as many entries as there can be, or as many as the caller wants", () => {
    expect(catalogListPath(CURSOR)).toBe("/api/datasets?limit=200");
    expect(catalogListPath(CURSOR, 20)).toBe("/api/datasets?limit=20");
    expect(catalogListPath(CURSOR, 5000)).toBe("/api/datasets?limit=200");
    for (const senseless of [0, -1, 1.5, Number.NaN]) {
      expect(catalogListPath(CURSOR, senseless), String(senseless)).toBe("/api/datasets?limit=200");
    }
  });

  test("a list that takes no page size is asked for none", () => {
    expect(catalogListPath(CURSOR_PLAIN, 20)).toBe("/api/datasets");
    expect(catalogListPath(OFFSET, 20)).toBe("/datasets");
    expect(
      nextOf(readCatalogListPage(CURSOR_PLAIN, { datasets: [], nextCursor: "c" }, 0, 20)),
    ).toBe("/api/datasets?cursor=c");
  });

  test("a cursor is followed until the answer names none, and an empty page is not the end", () => {
    expect(readCatalogListPage(CURSOR, { datasets: [one], nextCursor: "hb 1" }, 0)).toEqual({
      ok: true,
      entries: [{ id: "hb000001", name: "Oddball" }],
      read: 1,
      dropped: 0,
      next: "/api/datasets?limit=200&cursor=hb%201",
    });
    expect(nextOf(readCatalogListPage(CURSOR, { datasets: [], nextCursor: "c" }, 0, 20))).toBe(
      "/api/datasets?limit=20&cursor=c",
    );
    for (const nextCursor of [null, undefined]) {
      expect(nextOf(readCatalogListPage(CURSOR, { datasets: [one], nextCursor }, 0))).toBeNull();
    }
  });

  test("a cursor that is not text a client can send is refused", () => {
    const longest = "c".repeat(1024);
    expect(nextOf(readCatalogListPage(CURSOR, { datasets: [], nextCursor: longest }, 0))).toBe(
      `/api/datasets?limit=200&cursor=${longest}`,
    );
    for (const nextCursor of [7, "", "\ud800", `${longest}c`]) {
      expect(readCatalogListPage(CURSOR, { datasets: [one], nextCursor }, 0)).toEqual({
        ok: false,
        reason: "invalid_list_answer",
      });
    }
  });

  test("an offset counts what was read, and only an answer with no entry ends the list", () => {
    const datasets = [
      { dataset_id: "hc000001", name: "One" },
      { dataset_id: "hc000002", name: "Two" },
    ];
    // Two entries where 200 were asked for: a short page is not the last one.
    expect(readCatalogListPage(OFFSET_LIMITED, { datasets }, 50)).toEqual({
      ok: true,
      entries: [
        { id: "hc000001", name: "One" },
        { id: "hc000002", name: "Two" },
      ],
      read: 2,
      dropped: 0,
      next: "/datasets?limit=200&offset=52",
    });
    expect(readCatalogListPage(OFFSET, { datasets: [] }, 52)).toEqual({
      ok: true,
      entries: [],
      read: 0,
      dropped: 0,
      next: null,
    });
  });

  test("an entry whose id cannot be this backend's is left out, counted, and passed over", () => {
    const strangers = [
      { dataset_id: "nm000104", name: "Another backend's" },
      { dataset_id: "../admin", name: "No id" },
      { dataset_id: "", name: "Empty" },
    ];
    const mixed = [...strangers, { dataset_id: "hc000001", name: "\u001b[2J" }];
    expect(readCatalogListPage(OFFSET, { datasets: mixed }, 10)).toEqual({
      ok: true,
      // The name as it came: a client sanitizes it before it prints it.
      entries: [{ id: "hc000001", name: "\u001b[2J" }],
      read: 4,
      dropped: 3,
      next: "/datasets?offset=14",
    });
    // A page of strangers alone has no entry to give, and is not the end of the list.
    expect(readCatalogListPage(OFFSET, { datasets: strangers }, 10)).toEqual({
      ok: true,
      entries: [],
      read: 3,
      dropped: 3,
      next: "/datasets?offset=13",
    });
  });

  test("one answer that holds the whole list, as a bare array", () => {
    const whole = parsed(
      withParts({ "datasets.list.items": "", "datasets.list.paging": { style: "none" } }),
    );
    expect(catalogListPath(whole, 20)).toBe("/api/datasets");
    expect(readCatalogListPage(whole, [{ id: "hb000001", name: "" }], 0)).toEqual({
      ok: true,
      entries: [{ id: "hb000001", name: "" }],
      read: 1,
      dropped: 0,
      next: null,
    });
  });

  test("an answer the rule cannot read is refused whole, never read in part", () => {
    for (const answer of [
      null,
      "text",
      { error: "Not Found" },
      { datasets: {} },
      { datasets: [one, { id: "hb000002" }] },
      { datasets: [{ id: 1, name: "One" }] },
      { datasets: [null] },
    ]) {
      expect(readCatalogListPage(CURSOR, answer, 0), JSON.stringify(answer)).toEqual({
        ok: false,
        reason: "invalid_list_answer",
      });
    }
  });

  test("a backend with no catalog has no list to read", () => {
    const gitOnly = parsed(only("git", { git: "/git/{id}.git" }));
    expect(catalogListPath(gitOnly)).toBeNull();
    expect(readCatalogListPage(gitOnly, { datasets: [] }, 0)).toEqual({
      ok: false,
      reason: "no_catalog",
    });
  });
});

describe("a JSON Pointer names own members and array indexes only", () => {
  const document = { "a/b": { "c~d": [10, 20] }, "~1": "tilde one", list: [{ id: "x" }] };

  test("escapes, indexes and the whole document", () => {
    expect(resolveJsonPointer(document, "/a~1b/c~0d/1")).toBe(20);
    // RFC 6901, section 4: `~01` is `~1`, never `/`.
    expect(resolveJsonPointer(document, "/~01")).toBe("tilde one");
    expect(resolveJsonPointer(document, "/list/0/id")).toBe("x");
    expect(resolveJsonPointer(document, "")).toBe(document);
  });

  test("nothing for a missing member, a prototype's member, or an index that is not one", () => {
    for (const pointer of [
      "/b",
      "/list/1",
      "/list/00",
      "/list/length",
      "/toString",
      "/list/0/id/0",
    ]) {
      expect(resolveJsonPointer(document, pointer), pointer).toBeUndefined();
    }
  });
});

describe("the module is copied into other repositories, so it stands alone", () => {
  test("it imports nothing and compiles under the strict flags with no ambient types", () => {
    expect(ts.preProcessFile(readFileSync(MODULE, "utf8")).importedFiles).toEqual([]);
    const program = ts.createProgram([MODULE], {
      noEmit: true,
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      types: [],
    });
    const errors = ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(errors).toEqual([]);
  }, 30_000);
});
