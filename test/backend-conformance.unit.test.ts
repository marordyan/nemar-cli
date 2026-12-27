/**
 * The backend conformance suite itself (`shared/contract/backend-conformance/`, ADR 0197): does each
 * case fail when a backend does not do what the case asks, and only then?
 *
 * `host-b` is a whole backend of the authenticated data host's shape (ADR 0114), under a neutral name,
 * which this file serves on loopback: descriptor, catalog, manifest, git, objects and files, behind
 * sign-in, with git's own `Basic` on the git route. As it stands it passes every case. ONE TABLE then
 * changes one thing of it a row, and says which cases fail; every case of the suite is in at least one
 * row, which a test counts. The suite is meant for a backend that nobody here wrote, so a scripted one is
 * the only thing that can be wrong on purpose. nemar-api's own run, through the real Worker, is `backend/test/backend-conformance.test.ts`.
 *
 * Every run here goes through `conform`, which searches every detail for the credentials, for the
 * bodies the backend answered with and for an address.
 *
 * CI TIER: unit-pure. Offline: servers on loopback, and files read from disk.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { main } from "../scripts/backend-conformance";
import {
  BACKEND_CONTRACT_NAME,
  BACKEND_CONTRACT_VERSION,
  BACKEND_DESCRIPTOR_MAX_BYTES,
  BACKEND_DESCRIPTOR_PATH,
  BACKEND_LIST_PAGES_MAX,
} from "../shared/contract/backend";
import {
  type CaseResult,
  type ConformanceCredential,
  type ConformanceTarget,
  runBackendConformance,
} from "../shared/contract/backend-conformance/run";
import { dataPlaneManifestEntrySchema } from "../shared/contract/data-plane";

const SUITE = join(import.meta.dir, "../shared/contract/backend-conformance");

/** A JSON object a test changes one part of. */
type Json = Record<string, unknown>;

const READER_KEY = "reader-key-0123456789abcdef";
const STRANGER_KEY = "stranger-key-0123456789abcdef";
const gitBasic = (key: string) => `Basic ${btoa(`nemar:${key}`)}`;
const account = (key: string): ConformanceCredential => ({
  header: "Authorization",
  value: `Bearer ${key}`,
  git: { header: "Authorization", value: gitBasic(key) },
});

const DATASET = "hb000001";
/** Another one the reader may read, so that the list has two pages of one. */
const SECOND = "hb000002";
const UNKNOWN = "hb099900";
const COMMIT = "c".repeat(40);
const GIT_FILE = "sub-01/eeg/sub-01_task-a b_events.tsv";
const GIT_BYTES = "onset\tduration\n0\t1\n";
const KEY = `SHA256E-s7--${"ab".repeat(32)}.edf`;
const EMPTY_KEY = `SHA256E-s0--${"cd".repeat(32)}.edf`;
const ANNEXED: Readonly<Record<string, string>> = { [KEY]: "1234567", [EMPTY_KEY]: "" };
/** Text of the backend's own answers that no detail may repeat. */
const NOT_FOUND = "nothing-of-yours-is-here";

const OPENAPI: Json = { path: "/api/openapi.json", auth: "required" };

const DESCRIPTOR: Json = {
  contract: BACKEND_CONTRACT_NAME,
  contract_version: BACKEND_CONTRACT_VERSION,
  name: "host-b",
  api_version: "2.4.0",
  openapi: OPENAPI,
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

const ONE_MEBIBYTE = new Uint8Array(1024 * 1024).fill(32);

/** A body whose length no header says. */
const streamOf = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(text));
      stream.close();
    },
  });

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The manifest of `DATASET`: an annexed file with no bytes in it comes before the one that has some. */
const ENTRIES: readonly Json[] = [
  {
    path: GIT_FILE,
    size: GIT_BYTES.length,
    checksum_algorithm: "git",
    checksum: "d".repeat(40),
    bytes_url: `/f/${DATASET}/${COMMIT}/${encodePath(GIT_FILE)}`,
  },
  ...Object.entries(ANNEXED)
    .reverse()
    .map(([key, bytes]) => ({
      path: `sub-01/eeg/${bytes.length}.edf`,
      size: bytes.length,
      checksum_algorithm: "sha256",
      checksum: key.split("--")[1]?.slice(0, 64),
      bytes_url: `/o/${DATASET}/${key}`,
    })),
];

type Caller = "reader" | "stranger" | "anyone";

interface Asked {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly caller: Caller;
  readonly headers: Headers;
}

/** Answers a request in host-b's place, or nothing to let host-b answer it. */
type Change = (asked: Asked) => Response | undefined;

interface HostB {
  readonly base: string;
  readonly log: Asked[];
}

const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

function serve(answer: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const absent = () => json({ error: NOT_FOUND }, 404);

function signIn({ path }: Asked): Response {
  const headers: Record<string, string> = path.startsWith("/git/")
    ? { "WWW-Authenticate": 'Basic realm="host-b"' }
    : {};
  return json({ error: "unauthenticated" }, 401, headers);
}

function bytes(asked: Asked, body: string): Response {
  const headers = { "Content-Type": "application/octet-stream" };
  if (asked.method === "HEAD") {
    return new Response(null, { headers: { ...headers, "Content-Length": String(body.length) } });
  }
  if (asked.headers.get("Range") !== "bytes=0-0") return new Response(body, { headers });
  if (body === "") return new Response(null, { status: 416 });
  const range = { ...headers, "Content-Range": `bytes 0-0/${body.length}` };
  return new Response(body.slice(0, 1), { status: 206, headers: range });
}

/** The reader's list, one page at a time; the cursor is where the next one starts. */
function list(query: string, ids: readonly string[] = [DATASET, SECOND]): Response {
  const params = new URLSearchParams(query);
  const from = Number(params.get("cursor") ?? 0);
  const to = from + Number(params.get("limit") ?? 50);
  const datasets = ids.slice(from, to).map((id) => ({ id, name: `Dataset ${id}` }));
  return json({ datasets, nextCursor: to < ids.length ? String(to) : null });
}

const FILE_PATH = `/f/${DATASET}/${COMMIT}/${encodePath(GIT_FILE)}`;

/** What host-b answers when nothing is changed. */
function hostB(asked: Asked, descriptor: Json): Response {
  const { path, query, caller } = asked;
  if (path === BACKEND_DESCRIPTOR_PATH) {
    return json(descriptor, 200, {
      "Cache-Control": "public, max-age=300",
      "X-Nemar-Api-Version": "2.4.0",
    });
  }
  if (query === "?service=git-receive-pack") return json({ error: "forbidden" }, 403);
  if (caller === "anyone") return signIn(asked);
  if (path === "/api/openapi.json") return json({ openapi: "3.1.0", paths: {} });
  const mine = caller === "reader";
  if (path === "/api/datasets") return list(query, mine ? undefined : []);
  if (!mine) return absent();
  if (path === `/api/datasets/${DATASET}`) return json({ id: DATASET, name: "Oddball" });
  if (path === `/api/datasets/${DATASET}/manifest`) {
    return query === "" || query === `?ref=${COMMIT}` ? json(ENTRIES) : absent();
  }
  if (path === `/git/${DATASET}.git/info/refs` && query === "?service=git-upload-pack") {
    return new Response("001e# service=git-upload-pack\n", {
      headers: { "Content-Type": "application/x-git-upload-pack-advertisement" },
    });
  }
  if (path === FILE_PATH) return bytes(asked, GIT_BYTES);
  const object = ANNEXED[path.slice(`/o/${DATASET}/`.length)];
  if (path.startsWith(`/o/${DATASET}/`) && object !== undefined) return bytes(asked, object);
  return absent();
}

/** Who a request is from: a key is a `Bearer` on every route but git's, which takes it as git sends it. */
function callerOf(path: string, authorization: string | null): Caller {
  const sent = path.startsWith("/git/") ? gitBasic : (key: string) => `Bearer ${key}`;
  if (authorization === sent(READER_KEY)) return "reader";
  return authorization === sent(STRANGER_KEY) ? "stranger" : "anyone";
}

function startHostB(change: Change = () => undefined, descriptor: Json = DESCRIPTOR): HostB {
  const log: Asked[] = [];
  const base = serve((request) => {
    const { pathname, search } = new URL(request.url);
    const asked: Asked = {
      method: request.method,
      path: pathname,
      query: search,
      caller: callerOf(pathname, request.headers.get("Authorization")),
      headers: request.headers,
    };
    log.push(asked);
    return change(asked) ?? hostB(asked, descriptor);
  });
  return { base, log };
}

const BOTH = { credential: account(READER_KEY), otherCredential: account(STRANGER_KEY) };

/** No line of a run may repeat a key, a body or an address: they go into public logs. */
function expectQuiet(text: string): void {
  const keys = [READER_KEY, STRANGER_KEY].flatMap((key) => [key, btoa(`nemar:${key}`)]);
  for (const secret of [...keys, NOT_FOUND, GIT_BYTES]) {
    expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  }
  expect(text).not.toMatch(/https?:|127\.0\.0\.1|\?/i);
}

/** One run against a host, as both accounts unless `given` says otherwise. */
async function conform(
  { base }: Pick<HostB, "base">,
  given: Partial<ConformanceTarget> = BOTH,
): Promise<CaseResult[]> {
  const results = await runBackendConformance({
    base,
    dataset: DATASET,
    unknown: UNKNOWN,
    fetch: (request) => fetch(request),
    ...given,
  });
  for (const { detail } of results) expectQuiet(detail);
  return results;
}

const idsOf = (results: readonly CaseResult[], outcome: CaseResult["outcome"]) =>
  results.filter((result) => result.outcome === outcome).map(({ id }) => id);

const detailOf = (results: readonly CaseResult[], id: string) =>
  results.find((result) => result.id === id)?.detail;

/** A copy of the descriptor with the members at dotted paths set. */
function describedWith(parts: Record<string, unknown>): Json {
  const copy = structuredClone(DESCRIPTOR);
  for (const [path, value] of Object.entries(parts)) {
    const keys = path.split(".");
    const last = keys.pop() as string;
    let parent = copy;
    for (const key of keys) parent = parent[key] as Json;
    parent[last] = value;
  }
  return copy;
}

/** The manifest with one entry changed, answered to a reader at any ref that exists. */
const manifestWith =
  (index: number, change: Json): Change =>
  ({ path, caller, query }) =>
    path.endsWith("/manifest") && caller === "reader" && !query.includes("no-such-ref")
      ? json(ENTRIES.map((entry, at) => (at === index ? { ...entry, ...change } : entry)))
      : undefined;

type Match = (asked: Asked) => boolean;

const when =
  (matches: Match, answer: (asked: Asked) => Response): Change =>
  (asked) =>
    matches(asked) ? answer(asked) : undefined;

/** The first change that answers. */
const oneOf =
  (...changes: readonly Change[]): Change =>
  (asked) => {
    for (const change of changes) {
      const answer = change(asked);
      if (answer !== undefined) return answer;
    }
    return undefined;
  };

const by =
  (caller: Caller, matches: Match): Match =>
  (asked) =>
    asked.caller === caller && matches(asked);
const using =
  (method: string, matches: Match): Match =>
  (asked) =>
    asked.method === method && matches(asked);
/** Of the dataset that is here, or of the id that is not. */
const about =
  (id: string, matches: Match): Match =>
  (asked) =>
    asked.path.includes(id) && matches(asked);

const isDescriptor: Match = ({ path }) => path === BACKEND_DESCRIPTOR_PATH;
const isOpenApi: Match = ({ path }) => path === "/api/openapi.json";
const isAnyList: Match = ({ path }) => path === "/api/datasets";
const isList = by("reader", isAnyList);
const isItem: Match = ({ path }) => /^\/api\/datasets\/[^/]+$/.test(path);
const isAnyManifest: Match = ({ path }) => path.endsWith("/manifest");
const isManifest = by("reader", isAnyManifest);
/** A manifest at a ref that does not exist. */
const isNowhere: Match = ({ query }) => query === "?ref=conformance-no-such-ref";
const isFetch: Match = ({ query }) => query === "?service=git-upload-pack";
const isPush: Match = ({ query }) => query === "?service=git-receive-pack";
const isObject: Match = ({ path }) => path.startsWith("/o/");
const isFile: Match = ({ path }) => path.startsWith("/f/");
/** The object the range is asked of: the first that is not empty. */
const isRange = by("reader", ({ path, headers }) => path.endsWith(KEY) && headers.has("Range"));

/** What host-b answers for what is not there, to whoever asks. */
const refusalOf = (asked: Asked) => (asked.caller === "anyone" ? signIn(asked) : absent());

/** An answer with the status of a refusal and another body: it names the dataset it hides. */
const hidden = () => json({ error: NOT_FOUND, dataset: DATASET }, 404);

const DEPEND_ON_PARSE = [
  "descriptor.version",
  "descriptor.words",
  "descriptor.capabilities",
  "descriptor.headers",
  "descriptor.openapi",
];
const DEPEND_ON_ANSWER = [
  "descriptor.parses",
  "descriptor.version",
  "descriptor.words",
  "descriptor.capabilities",
  "descriptor.paths",
  "descriptor.headers",
  "descriptor.head",
  "descriptor.open",
  "descriptor.openapi",
];
const DEPEND_ON_ENTRIES = [
  "manifest.ref",
  "manifest.git-tracked",
  "manifest.git-tracked-read",
  "manifest.annexed",
  "objects.range",
  "objects.unknown",
  "errors.git-tracked",
  "errors.annexed",
  "errors.object",
  "errors.file",
];

interface Row {
  readonly what: string;
  /** What host-b's descriptor says instead, at dotted paths. */
  readonly described?: Record<string, unknown>;
  readonly change?: Change;
  /** The cases that fail, in the suite's order, each with what its detail says. */
  readonly fails: Readonly<Record<string, RegExp>>;
  /** The cases that are skipped because of it. */
  readonly skips?: readonly string[];
}

/**
 * A cache on the way that keeps the reader's answers by address alone. It belongs to one row, so to one
 * run: what it holds is what the suite itself had the reader ask for.
 */
function cacheOf(matches: Match): Change {
  const held = new Set<string>();
  return (asked) => {
    if (!matches(asked)) return undefined;
    const address = `${asked.path}${asked.query}`;
    if (asked.caller === "reader") held.add(address);
    else if (held.has(address)) return hostB({ ...asked, caller: "reader" }, DESCRIPTOR);
    return undefined;
  };
}

const WITHOUT_MANIFEST = {
  capabilities: ["catalog", "git", "objects"],
  routes: Object.fromEntries(
    Object.entries(DESCRIPTOR.routes as Json).filter(([name]) => name !== "manifest"),
  ),
};
const WITHOUT_OBJECTS = {
  capabilities: ["catalog", "git", "manifest"],
  routes: Object.fromEntries(
    Object.entries(DESCRIPTOR.routes as Json).filter(([name]) => name !== "objects"),
  ),
};
const WITHOUT_FILES = {
  routes: Object.fromEntries(
    Object.entries(DESCRIPTOR.routes as Json).filter(([name]) => name !== "files"),
  ),
};
/** A list paged by an offset, as nemar-api's is. */
const BY_OFFSET = {
  "datasets.list.paging": {
    style: "offset",
    param: "offset",
    limit: { param: "limit", max: 200 },
  },
};

const ROWS: readonly Row[] = [
  // descriptor
  {
    what: "no descriptor",
    change: when(using("GET", isDescriptor), absent),
    fails: { "descriptor.answers": /^404 at/ },
    skips: DEPEND_ON_ANSWER,
  },
  {
    what: "a page where the descriptor should be",
    change: when(isDescriptor, () => new Response("<html>")),
    fails: { "descriptor.answers": /not JSON/ },
    skips: DEPEND_ON_ANSWER,
  },
  {
    what: "a descriptor one byte longer than a client reads",
    change: when(isDescriptor, () => new Response(" ".repeat(BACKEND_DESCRIPTOR_MAX_BYTES + 1))),
    fails: { "descriptor.answers": /longer than the 65536 bytes/ },
    skips: DEPEND_ON_ANSWER,
  },
  {
    what: "a descriptor a client refuses",
    described: { name: "Host B" },
    fails: { "descriptor.parses": /invalid_name/ },
    skips: DEPEND_ON_PARSE,
  },
  {
    what: "a contract version this suite does not judge",
    described: { contract_version: "1.7.0" },
    fails: { "descriptor.version": /1\.7\.0/ },
  },
  ...(
    [
      ["the top level", "motto", "motto"],
      ["openapi", "openapi.pth", "openapi.pth"],
      ["auth", "auth.metods", "auth.metods"],
      ["datasets", "datasets.curent_ref", "datasets.curent_ref"],
      ["datasets.ids", "datasets.ids.excluded_prefixs", "datasets.ids.excluded_prefixs"],
      ["datasets.list", "datasets.list.nam", "datasets.list.nam"],
      ["the paging", "datasets.list.paging.limt", "datasets.list.paging.limt"],
      [
        "the page limit",
        "datasets.list.paging.limit.maximum",
        "datasets.list.paging.limit.maximum",
      ],
      ["the routes", "routes.zarr_index", "routes.zarr_index"],
    ] as const
  ).map(([where, path, said]) => ({
    what: `a mistyped key in ${where}`,
    described: { [path]: "x" },
    fails: { "descriptor.words": new RegExp(`: ${said.replaceAll(".", "\\.")}$`) },
  })),
  {
    what: "a capability the contract does not name",
    described: { capabilities: ["catalog", "git", "objects", "manifest", "zar"] },
    fails: { "descriptor.words": /capabilities: zar$/ },
  },
  {
    what: "an auth method the contract does not name",
    described: { "auth.methods": ["api_key", "sesion"] },
    fails: { "descriptor.words": /auth\.methods: sesion$/ },
  },
  {
    what: "no auth method the contract names",
    described: { "auth.methods": ["passkey"] },
    fails: { "descriptor.words": /auth\.methods: passkey$/ },
  },
  {
    what: "a name that is more than a word, which is not repeated",
    described: { "\u001b[2J https://x/?key": 1 },
    fails: { "descriptor.words": /: \(no plain word\)$/ },
  },
  {
    what: "more names than a detail holds",
    described: { a1: 1, a2: 1, a3: 1, a4: 1, a5: 1, a6: 1, a7: 1 },
    fails: { "descriptor.words": /: a1, a2, a3, a4, a5$/ },
  },
  {
    what: "a capability with no case in this version",
    described: { capabilities: ["catalog", "git", "objects", "manifest", "zarr"] },
    fails: { "descriptor.capabilities": /zarr$/ },
  },
  {
    what: "an absolute address in a place a client reads",
    described: { agreements: ["HTTP://agreements.example.org/1"] },
    fails: { "descriptor.paths": /at \/agreements\/0$/ },
  },
  {
    what: "an absolute address where a client does not look",
    described: { "openapi.docs": " https://docs.example.org/" },
    fails: { "descriptor.words": /openapi\.docs$/, "descriptor.paths": /at \/openapi\/docs$/ },
  },
  {
    what: "an absolute address under a key that is more than a word",
    described: { "openapi.\u001b[2J": "https://docs.example.org/" },
    fails: {
      "descriptor.words": /openapi\.\(no plain word\)$/,
      "descriptor.paths": /at \/openapi\/\(no plain word\)$/,
    },
  },
  {
    what: "an absolute address as a key",
    described: { "openapi.mirrors": { "https://mirror.example.org": true } },
    fails: {
      "descriptor.words": /openapi\.mirrors$/,
      "descriptor.paths": /a key of \/openapi\/mirrors\/$/,
    },
  },
  {
    what: "an absolute address for a route: a client refuses it too",
    described: { "routes.git": "https://git.example.org/{id}.git" },
    fails: { "descriptor.parses": /invalid_route/, "descriptor.paths": /at \/routes\/git$/ },
    skips: DEPEND_ON_PARSE,
  },
  {
    what: "no Cache-Control",
    change: when(isDescriptor, () => json(DESCRIPTOR, 200, { "X-Nemar-Api-Version": "2.4.0" })),
    fails: { "descriptor.headers": /Cache-Control/ },
  },
  {
    what: "no version header",
    change: when(isDescriptor, () => json(DESCRIPTOR, 200, { "Cache-Control": "no-store" })),
    fails: { "descriptor.headers": /^no X-Nemar-Api-Version/ },
  },
  {
    what: "a version header that is not api_version",
    described: { api_version: "2.5.0" },
    fails: { "descriptor.headers": /is not api_version/ },
  },
  {
    what: "no HEAD of the descriptor",
    change: when(using("HEAD", isDescriptor), () => json({}, 405)),
    fails: { "descriptor.head": /^405 at HEAD/ },
  },
  {
    what: "a HEAD of the descriptor without its headers",
    change: when(using("HEAD", isDescriptor), () => new Response(null)),
    fails: { "descriptor.head": /Cache-Control header .* is not that of a GET/ },
  },
  {
    what: "a descriptor that says something else to a reader, in as many bytes",
    change: when(by("reader", isDescriptor), () => json({ ...DESCRIPTOR, name: "host-r" })),
    fails: { "descriptor.open": /other bytes/ },
  },
  {
    what: "a descriptor that is refused to a reader",
    change: when(by("reader", isDescriptor), () => json(DESCRIPTOR, 403)),
    fails: { "descriptor.open": /^403 at/ },
  },
  {
    what: "no OpenAPI document where the descriptor says",
    change: when(by("reader", isOpenApi), absent),
    fails: { "descriptor.openapi": /^404 at openapi\.path, not 200$/ },
  },
  {
    what: "a page where the OpenAPI document should be",
    change: when(by("reader", isOpenApi), () => new Response("<html>")),
    fails: { "descriptor.openapi": /no OpenAPI document/ },
  },
  {
    what: "JSON that is no OpenAPI document",
    change: when(by("reader", isOpenApi), () => json({ error: NOT_FOUND })),
    fails: { "descriptor.openapi": /no OpenAPI document/ },
  },
  {
    what: "an OpenAPI document that is open to anyone and said not to be",
    change: when(isOpenApi, () => json({ openapi: "3.1.0" })),
    fails: { "descriptor.openapi": /^200 at openapi\.path without a credential/ },
  },
  {
    what: "an OpenAPI document that is said to be open and is not",
    described: { "openapi.auth": "none" },
    fails: { "descriptor.openapi": /^401 at openapi\.path, not 200$/ },
  },
  // catalog
  {
    what: "ids the backend's own dataset does not match",
    described: { "datasets.ids": { prefixes: ["hc"], digits: 6 } },
    fails: {
      "catalog.ids": /does not match dataset$/,
      "catalog.list": /does not match 2 of 2 entries/,
      "manifest.entries": /invalid_id/,
      "errors.manifest": /invalid_id/,
    },
    skips: ["manifest.ref", ...DEPEND_ON_ENTRIES.slice(1, 6), "errors.list"].concat(
      DEPEND_ON_ENTRIES.slice(6),
    ),
  },
  {
    what: "a list with an entry of another backend's",
    change: when(isList, ({ query }) => list(query, [DATASET, "nm000104"])),
    fails: { "catalog.list": /does not match 1 of 2 entries/ },
  },
  {
    what: "a list that is not where the descriptor says",
    described: { "datasets.list.items": "/items" },
    fails: {
      "catalog.list": /invalid_list_answer/,
      "catalog.paging": /invalid_list_answer/,
      "errors.list": /invalid_list_answer/,
    },
  },
  {
    what: "a list with nothing in it, which shows nothing",
    change: when(isList, ({ query }) => list(query, [])),
    fails: {},
    skips: ["catalog.list", "catalog.paging", "errors.list"],
  },
  {
    what: "a list whose first page is empty, which shows nothing of the next",
    change: when(isList, ({ query }) =>
      query === "?limit=1" ? json({ datasets: [], nextCursor: "0" }) : list(query),
    ),
    fails: {},
    skips: ["catalog.paging"],
  },
  {
    what: "a list of one page, which shows nothing of the next",
    change: when(isList, ({ query }) => list(query, [DATASET])),
    fails: {},
    skips: ["catalog.paging"],
  },
  {
    what: "a list that is not UTF-8",
    change: when(
      isList,
      () => new Response(Buffer.from(`{"datasets":[{"id":"${DATASET}","name":"\xe9"}]}`, "latin1")),
    ),
    fails: {
      "catalog.list": /not JSON/,
      "catalog.paging": /not JSON/,
      "errors.list": /not JSON/,
    },
  },
  {
    what: "a list that ignores its cursor",
    change: when(isList, ({ query }) =>
      json({ datasets: [{ id: DATASET, name: "" }], nextCursor: `${query.length}` }),
    ),
    fails: { "catalog.paging": /entries of the first again/ },
  },
  {
    what: "a list that ignores the size of a page",
    change: when(isList, () => list("?limit=50")),
    fails: { "catalog.paging": /^2 entries in a page that was asked to hold 1$/ },
  },
  {
    what: "a list that ignores its offset",
    described: BY_OFFSET,
    change: when(isAnyList, ({ caller }) =>
      caller === "reader" ? list("?limit=1") : json({ datasets: [] }),
    ),
    fails: { "catalog.paging": /entries of the first again/ },
  },
  {
    what: "a list that ends at its first offset, and holds more",
    described: BY_OFFSET,
    change: when(isAnyList, ({ caller, query }) =>
      caller === "reader" && !query.includes("offset") ? list(query) : json({ datasets: [] }),
    ),
    fails: { "catalog.paging": /^the next page is empty, and the list has 2 entries$/ },
  },
  {
    what: "no item for a dataset it holds",
    change: when(by("reader", isItem), absent),
    fails: { "catalog.item": /^404 at catalog_item, not 200$/ },
    // The reader is refused as a stranger is, so nothing is shown.
    skips: ["errors.item"],
  },
  {
    what: "an unknown id that is a bad request",
    change: when(about(UNKNOWN, by("reader", isItem)), () => json({ error: NOT_FOUND }, 400)),
    fails: { "catalog.unknown": /^400 at/ },
  },
  // manifest
  {
    what: "a manifest in an envelope",
    change: when(isManifest, () => json({ files: ENTRIES })),
    fails: { "manifest.entries": /not a bare array/ },
    skips: DEPEND_ON_ENTRIES,
  },
  {
    what: "an empty manifest, where the contract says 404",
    change: when(isManifest, () => json([])),
    fails: { "manifest.entries": /404 is due/ },
    skips: DEPEND_ON_ENTRIES,
  },
  {
    what: "a manifest too large for one answer, which the contract allows",
    change: when(isManifest, () => json({ error: "too many files" }, 413)),
    fails: {},
    skips: ["manifest.entries", ...DEPEND_ON_ENTRIES],
  },
  {
    what: "a manifest that is cut short",
    change: when(isManifest, () => new Response('[{"path":"a"')),
    fails: { "manifest.entries": /not JSON/ },
    skips: DEPEND_ON_ENTRIES,
  },
  {
    what: "a manifest that ignores the ref it is asked at",
    change: when(isManifest, () => json(ENTRIES)),
    fails: { "manifest.ref": /^200 at manifest at a ref that does not exist, not 404$/ },
  },
  {
    what: "a manifest that takes no ref",
    change: when(
      (asked) => isManifest(asked) && asked.query !== "",
      () => json({}, 400),
    ),
    fails: { "manifest.ref": /^400 at manifest at the current state's ref/ },
  },
  {
    what: "a manifest with other files at the ref of its own state",
    change: when(
      (asked) => isManifest(asked) && asked.query === `?ref=${COMMIT}`,
      () => json(ENTRIES.slice(1)),
    ),
    fails: { "manifest.ref": /^other files at/ },
  },
  {
    what: "a size that is less than the file's",
    change: manifestWith(0, { size: 5 }),
    fails: {
      "manifest.git-tracked": /Content-Length is not size/,
      "manifest.git-tracked-read": /^more bytes than size/,
    },
  },
  {
    what: "a file that is served shorter than its HEAD says",
    change: when(by("reader", using("GET", isFile)), () => new Response(GIT_BYTES.slice(1))),
    fails: { "manifest.git-tracked-read": /^fewer bytes than size/ },
  },
  {
    what: "a file whose HEAD alone is served",
    change: when(by("reader", using("GET", isFile)), () => json({}, 503)),
    fails: {
      "manifest.git-tracked-read": /^503 at/,
      "errors.git-tracked": /^503 at .* to the reader of restricted$/,
      "errors.file": /^503 at files to the reader of restricted$/,
    },
  },
  {
    what: "a file whose HEAD has no Content-Length",
    change: when(
      by("reader", using("HEAD", isFile)),
      () => new Response(new ReadableStream({ pull: (stream) => stream.enqueue(ONE_MEBIBYTE) })),
    ),
    fails: { "manifest.git-tracked": /^no Content-Length header/ },
  },
  {
    what: "a git-tracked file whose HEAD redirects to another one",
    change: when(by("reader", using("HEAD", isFile)), () =>
      Response.redirect(`/o/${DATASET}/${KEY}`, 302),
    ),
    fails: { "manifest.git-tracked": /Content-Length is not size/ },
  },
  {
    what: "an annexed file whose HEAD redirects to nothing",
    change: when(by("reader", using("HEAD", about(EMPTY_KEY, isObject))), () =>
      Response.redirect("/gone", 302),
    ),
    fails: { "manifest.annexed": /^302, then 404 at/ },
  },
  {
    what: "an annexed file whose HEAD redirects to another one",
    change: when(by("reader", using("HEAD", about(EMPTY_KEY, isObject))), () =>
      Response.redirect(`/o/${DATASET}/${KEY}`, 302),
    ),
    fails: { "manifest.annexed": /Content-Length is not size/ },
  },
  {
    what: "an annexed file whose address is no HTTP address",
    change: manifestWith(1, { bytes_url: "file:///etc/hosts" }),
    fails: {
      "manifest.annexed": /no HTTP address/,
      "objects.unknown": /not an address of the objects route/,
      "errors.annexed": /no HTTP address/,
      "errors.object": /not an address of the objects route/,
    },
  },
  {
    what: "an annexed file whose address is longer than the objects route",
    change: manifestWith(1, { bytes_url: `/o/${DATASET}/${EMPTY_KEY}/more` }),
    fails: {
      "manifest.annexed": /^404 at/,
      "objects.unknown": /not an address of the objects route/,
      "errors.object": /not an address of the objects route/,
    },
    skips: ["errors.annexed"],
  },
  {
    what: "a git-tracked file whose address is not of the files route",
    described: { "routes.files": "/files/{id}/{ref}/{path}" },
    fails: { "errors.file": /not an address of the files route/ },
    skips: ["manifest.ref"],
  },
  // git
  {
    what: "a repository that is a page",
    change: when(
      by("reader", isFetch),
      () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
    ),
    fails: { "git.advertisement": /Content-Type/ },
  },
  {
    what: "an advertisement whose media type git does not take",
    change: when(
      by("reader", isFetch),
      () =>
        new Response("001e# service=git-upload-pack\n", {
          headers: {
            "Content-Type": "application/x-git-upload-pack-advertisement; charset=utf-8",
          },
        }),
    ),
    fails: { "git.advertisement": /Content-Type/ },
  },
  {
    what: "a repository anyone reads",
    change: when(
      about(DATASET, by("anyone", isFetch)),
      () => new Response("001e# service=git-upload-pack\n"),
    ),
    fails: {
      "git.sign-in": /^200 at .*, not 401$/,
      "errors.git": /^200 at GET git-upload-pack with no credential, which is no refusal$/,
    },
  },
  {
    what: "a 401 that does not make git ask for a credential",
    change: when(by("anyone", isFetch), () => json({}, 401)),
    fails: { "git.sign-in": /^no WWW-Authenticate/ },
  },
  {
    what: "a 401 that asks for what git does not send",
    change: when(by("anyone", isFetch), () =>
      json({}, 401, { "WWW-Authenticate": 'Bearer realm="basic"' }),
    ),
    fails: { "git.sign-in": /does not offer Basic/ },
  },
  {
    what: "a 401 for a repository that is here, and a 404 for one that is not",
    change: when(about(UNKNOWN, by("anyone", isFetch)), absent),
    fails: {
      "git.sign-in": /tells a dataset from unknown by the status, 401 and 404$/,
      "errors.git": /tells a dataset from unknown by the status, 401 and 404$/,
    },
  },
  {
    what: "a challenge that names the repository",
    change: when(about(DATASET, by("anyone", isFetch)), () =>
      json({ error: "unauthenticated" }, 401, { "WWW-Authenticate": `Basic realm="${DATASET}"` }),
    ),
    fails: {
      "git.sign-in": /by the www-authenticate header$/,
      "errors.git": /by the www-authenticate header$/,
    },
  },
  {
    what: "a repository that takes a push",
    change: when(isPush, () => new Response("001f# service=git-receive-pack\n")),
    fails: { "git.no-push": /^200 at/, "git.no-push-anonymous": /^200 at/ },
  },
  {
    what: "a push that asks a reader with a credential for one",
    change: when(by("reader", isPush), () => json({}, 401)),
    fails: { "git.no-push": /^401 at .*, not 403$/ },
  },
  {
    what: "a push to an unknown repository whose answer names another",
    change: when(by("anyone", isPush), () => json({ error: "forbidden", similar: DATASET }, 403)),
    fails: { "git.no-push-anonymous": /of unknown names restricted$/ },
  },
  {
    what: "a push that asks for a credential only where there is a repository",
    change: when(about(DATASET, by("anyone", isPush)), () => json({}, 401)),
    fails: { "git.no-push-anonymous": /by the status, 401 and 403$/ },
  },
  {
    what: "a push that is refused in another way where there is no repository",
    change: when(about(UNKNOWN, isPush), absent),
    fails: {
      "git.no-push": /with a credential tells .* by the status, 403 and 404$/,
      "git.no-push-anonymous": /without a credential tells .* by the status, 403 and 404$/,
    },
  },
  {
    what: "upload declared, whose cases a later version holds",
    described: { capabilities: ["catalog", "git", "objects", "manifest", "upload"] },
    change: when(isPush, () => new Response("001f# service=git-receive-pack\n")),
    fails: { "descriptor.capabilities": /upload$/ },
    skips: ["git.no-push", "git.no-push-anonymous"],
  },
  // objects
  ...(
    [
      [503, "a refusal"],
      [204, "an empty success"],
      [404, "a refusal that names another place"],
    ] as const
  ).map(([status, what]) => ({
    what: `an object whose range is ${what}`,
    change: when(
      isRange,
      () => new Response(null, { status, headers: { Location: `/o/${DATASET}/${EMPTY_KEY}` } }),
    ),
    fails: { "objects.range": new RegExp(`^${status} at objects, not 206 or 200$`) },
  })),
  {
    what: "an object that redirects without saying where",
    change: when(isRange, () => new Response(null, { status: 302 })),
    fails: { "objects.range": /^302 at objects, not 206 or 200$/ },
  },
  {
    what: "an object that redirects for ever",
    change: when(isRange, ({ path }) => Response.redirect(path, 302)),
    fails: { "objects.range": /more than 5 redirects/ },
  },
  {
    what: "an object that redirects to something that is not served over HTTP",
    change: when(
      isRange,
      () => new Response(null, { status: 302, headers: { Location: "file:///etc/hosts" } }),
    ),
    fails: { "objects.range": /^302 at objects to no HTTP address$/ },
  },
  ...(
    [
      ["no Content-Range", "1", undefined, /Content-Range/],
      ["the Content-Range of another size", "1", "bytes 0-0/8", /Content-Range/],
      ["the Content-Range of another byte", "1", "bytes 1-1/7", /Content-Range/],
      ["more than the byte that was asked for", "12", "bytes 0-0/7", /more than one byte$/],
      ["no byte at all", "", "bytes 0-0/7", /no byte$/],
    ] as const
  ).map(([what, body, range, says]) => ({
    what: `a range with ${what}`,
    change: when(
      isRange,
      () =>
        new Response(body, {
          status: 206,
          headers: range === undefined ? {} : { "Content-Range": range },
        }),
    ),
    fails: { "objects.range": says },
  })),
  ...(["12345678", "123456"] as const).flatMap((body) => [
    {
      what: `a whole object of ${body.length} bytes, whose size is 7`,
      change: when(isRange, () => new Response(body)),
      fails: { "objects.range": /its length is not size$/ },
    },
    {
      what: `a whole object of ${body.length} bytes that does not say so, whose size is 7`,
      change: when(isRange, () => new Response(streamOf(body))),
      fails: { "objects.range": /its length is not size$/ },
    },
  ]),
  {
    what: "an unknown key that is a bad request",
    change: when(by("reader", about("--000000", isObject)), () => json({}, 400)),
    fails: { "objects.unknown": /^400 at/ },
  },
  {
    what: "objects declared, and no manifest to learn a key from",
    described: WITHOUT_MANIFEST,
    fails: {
      "objects.range": /^manifest is not declared/,
      "objects.unknown": /^manifest is not declared/,
      "errors.object": /^manifest is not declared/,
    },
  },
  // errors: a stranger, a caller with no credential, and a HEAD of either
  ...(["stranger", "anyone"] as const).flatMap((caller): Row[] => {
    const who = caller === "stranger" ? "another account" : "no credential";
    const read = (what: string) => new RegExp(`^200 at GET ${what} with ${who}, which is no`);
    const headed = (what: string) => new RegExp(`^200 at HEAD ${what} with ${who}, which is no`);
    const ranged = (what: string) =>
      new RegExp(`^200 at a range ${what} with ${who}, which is no refusal$`);
    const theDataset = (matches: Match) => about(DATASET, by(caller, matches));
    const tracked = "the bytes_url of the first git-tracked file";
    const annexed = "the bytes_url of the first annexed file";
    const served = () => new Response("x");
    return [
      {
        what: `a list that shows ${who} a dataset it may not read`,
        change: when(by(caller, isAnyList), ({ query }) => list(query)),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `a list that shows it to ${who} on a later page`,
        change: when(by(caller, isAnyList), ({ query }) =>
          list(query.replace("limit=200", "limit=1"), [SECOND, "hb000003", DATASET]),
        ),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `an item that ${who} reads`,
        change: when(theDataset(isItem), served),
        fails: { "errors.item": read("catalog_item") },
      },
      {
        what: `an item whose HEAD ${who} reads`,
        change: when(theDataset(using("HEAD", isItem)), served),
        fails: { "errors.item": headed("catalog_item") },
      },
      {
        what: `a manifest that ${who} reads`,
        change: when(theDataset(isAnyManifest), served),
        fails: { "errors.manifest": read("manifest") },
      },
      {
        what: `a manifest whose HEAD ${who} reads`,
        change: when(theDataset(using("HEAD", isAnyManifest)), served),
        fails: { "errors.manifest": headed("manifest") },
      },
      {
        what: `an object that ${who} reads`,
        change: when(theDataset(isObject), served),
        fails: { "errors.annexed": read(annexed), "errors.object": read("objects") },
      },
      {
        what: `an object whose HEAD ${who} reads`,
        change: when(theDataset(using("HEAD", isObject)), served),
        fails: { "errors.annexed": headed(annexed), "errors.object": headed("objects") },
      },
      {
        what: `a file that ${who} reads`,
        change: when(theDataset(isFile), served),
        fails: { "errors.git-tracked": read(tracked), "errors.file": read("files") },
      },
      {
        what: `a file whose HEAD ${who} reads`,
        change: when(theDataset(using("HEAD", isFile)), served),
        fails: { "errors.git-tracked": headed(tracked), "errors.file": headed("files") },
      },
      {
        what: `a manifest that ${who} reads at its ref alone`,
        change: when(
          (asked) => theDataset(isAnyManifest)(asked) && asked.query === `?ref=${COMMIT}`,
          served,
        ),
        fails: { "errors.manifest": read("manifest at its ref") },
      },
      {
        what: `an object that ${who} reads a part of`,
        change: when(
          theDataset((asked) => isObject(asked) && asked.headers.has("Range")),
          served,
        ),
        fails: { "errors.annexed": ranged(annexed), "errors.object": ranged("objects") },
      },
      {
        what: `a file that ${who} reads a part of`,
        change: when(
          theDataset((asked) => isFile(asked) && asked.headers.has("Range")),
          served,
        ),
        fails: { "errors.git-tracked": ranged(tracked), "errors.file": ranged("files") },
      },
      {
        what: `a refusal that gives ${who} the file as its body, whatever is asked for`,
        described: WITHOUT_FILES,
        change: when(by(caller, isFile), () => new Response(GIT_BYTES, { status: 403 })),
        fails: { "errors.git-tracked": /^403 at GET .*, with what its reader gets as the body$/ },
        skips: ["manifest.ref"],
      },
      {
        what: `a list that names it to ${who} beside its entries`,
        change: when(by(caller, isAnyList), () =>
          json({ datasets: [], nextCursor: null, hidden: [DATASET.toUpperCase()] }),
        ),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `a list that names it to ${who} in its cursor`,
        change: when(by(caller, isAnyList), ({ query }) =>
          json({ datasets: [], nextCursor: query.includes("cursor") ? null : DATASET }),
        ),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `a list that names it to ${who} in a header`,
        change: when(by(caller, isAnyList), () =>
          json({ datasets: [] }, 200, { Link: `</api/datasets?after=${DATASET}>; rel="next"` }),
        ),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `a list that is refused to ${who} and names it all the same`,
        change: when(by(caller, isAnyList), () => json({ hidden: [DATASET] }, 403)),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `a list that names it to ${who} on a page of one alone`,
        change: when(by(caller, isAnyList), ({ query }) =>
          list(query, query === "?limit=1" ? [DATASET] : []),
        ),
        fails: { "errors.list": new RegExp(`with ${who} names restricted$`) },
      },
      {
        what: `a list that shows ${who} an entry that is no id of the backend's`,
        change: when(by(caller, isAnyList), ({ query }) => list(query, ["nm000104"])),
        fails: {
          "errors.list": new RegExp(`^datasets\\.ids does not match 1 entries of .*${who}$`),
        },
      },
      {
        what: `an answer for an unknown item that names another to ${who}`,
        change: when(by(caller, isItem), () =>
          json({ error: NOT_FOUND, similar: [DATASET.toUpperCase()] }, 404),
        ),
        fails: { "errors.item": new RegExp(`with ${who} of unknown names restricted$`) },
      },
      {
        what: `an object that ${who} is sent on to`,
        change: when(theDataset(using("GET", isObject)), () => Response.redirect("/signed", 302)),
        fails: {
          "errors.annexed": /^302 at GET .*, which is no refusal$/,
          "errors.object": /^302 at GET objects .*, which is no refusal$/,
        },
      },
      {
        what: `a file that ${who} reads and no route names`,
        described: WITHOUT_FILES,
        change: when(theDataset(isFile), served),
        fails: { "errors.git-tracked": read(tracked) },
        skips: ["manifest.ref"],
      },
      {
        what: `an object that ${who} reads and no capability declares`,
        described: WITHOUT_OBJECTS,
        change: when(theDataset(isObject), served),
        fails: { "errors.annexed": read(annexed) },
      },
    ];
  }),
  {
    what: "a repository that a stranger reads",
    change: when(
      about(DATASET, by("stranger", isFetch)),
      () => new Response("001e# service=git-upload-pack\n"),
    ),
    fails: { "errors.git": /^200 at GET git-upload-pack with another account/ },
  },
  {
    what: "an item that a stranger is given, whose bytes do not come",
    change: when(
      about(DATASET, by("stranger", isItem)),
      () => new Response(new ReadableStream({ start: (stream) => stream.enqueue(ONE_MEBIBYTE) })),
    ),
    fails: { "errors.item": /^200 at GET catalog_item with another account/ },
  },
  {
    what: "a repository whose refs a stranger reads by git's older protocol",
    change: when(
      ({ path, query, caller }) =>
        path === `/git/${DATASET}.git/info/refs` && query === "" && caller === "stranger",
      () => new Response(`${COMMIT}\trefs/heads/main\n`),
    ),
    fails: { "errors.git": /^200 at GET info\/refs with no service with another account/ },
  },
  ...(
    [
      ["items", isItem, { "errors.item": /^200 at GET catalog_item with another account/ }],
      ["manifests", isAnyManifest, { "errors.manifest": /^200 at GET manifest with another/ }],
      [
        "objects",
        about(EMPTY_KEY, isObject),
        {
          "errors.annexed": /^200 at GET .* with another account/,
          "errors.object": /^200 at GET objects with another account/,
        },
      ],
    ] as const
  ).map(([what, matches, fails]) => ({
    what: `a cache of ${what} that takes no notice of who asks`,
    change: cacheOf(using("GET", matches)),
    fails,
  })),
  // errors: a refusal that tells what is here from what is not
  {
    what: "an item that is forbidden to a stranger where an unknown one is not found",
    change: when(about(DATASET, by("stranger", isItem)), () => json({ error: NOT_FOUND }, 403)),
    fails: { "errors.item": /by the status, 403 and 404$/ },
  },
  {
    what: "an item that asks a caller to sign in where an unknown one is not found",
    change: when(about(UNKNOWN, by("anyone", isItem)), absent),
    fails: { "errors.item": /with no credential tells .* by the status, 401 and 404$/ },
  },
  {
    what: "an item that tells a stranger it is there, by saying nothing",
    change: when(about(DATASET, by("stranger", isItem)), () => new Response(null, { status: 404 })),
    fails: { "errors.item": /by the body$/ },
  },
  {
    what: "a manifest that tells a stranger it is there, in the body alone",
    change: when(about(DATASET, by("stranger", isAnyManifest)), hidden),
    fails: { "errors.manifest": /by the body$/ },
  },
  {
    what: "an object that tells a stranger it is there",
    change: when(about(DATASET, by("stranger", isObject)), hidden),
    fails: { "errors.annexed": /by the body$/, "errors.object": /by the body$/ },
  },
  {
    what: "a file that tells a stranger it is there",
    change: when(about(DATASET, by("stranger", isFile)), hidden),
    fails: { "errors.git-tracked": /by the body$/, "errors.file": /by the body$/ },
  },
  {
    what: "a repository that tells a stranger it is there",
    change: when(about(DATASET, by("stranger", isFetch)), hidden),
    fails: { "errors.git": /by the body$/ },
  },
  {
    what: "an object whose HEAD gives a stranger its size",
    change: when(
      about(DATASET, by("stranger", using("HEAD", isObject))),
      () =>
        new Response(null, {
          status: 404,
          headers: { "Content-Type": "application/json", "Content-Length": "7" },
        }),
    ),
    fails: {
      "errors.annexed": /^HEAD the bytes_url .* by the content-length header$/,
      "errors.object": /^HEAD objects .* by the content-length header$/,
    },
  },
  {
    what: "a refusal with a header of its own",
    change: when(about(DATASET, by("stranger", isItem)), () =>
      json({ error: NOT_FOUND }, 404, { "X-Dataset-State": "embargoed" }),
    ),
    fails: { "errors.item": /by a header not named here$/ },
  },
  {
    what: "a refusal without a header that the other has",
    change: when(about(UNKNOWN, by("stranger", isItem)), () =>
      json({ error: NOT_FOUND }, 404, { Vary: "Authorization" }),
    ),
    fails: { "errors.item": /by the vary header$/ },
  },
  {
    what: "a header whose name repeats the credential",
    change: when(about(DATASET, by("stranger", isItem)), () =>
      json({ error: NOT_FOUND }, 404, {
        [`x-${STRANGER_KEY}`]: "1",
        [STRANGER_KEY.slice(0, 16)]: "1",
      }),
    ),
    fails: { "errors.item": /by a header not named here$/ },
  },
  {
    what: "a header with a new value every time, on the refusals of what is here alone",
    change: when(about(DATASET, by("stranger", isItem)), () =>
      json({ error: NOT_FOUND }, 404, { "X-Trace": crypto.randomUUID() }),
    ),
    fails: { "errors.item": /by a header not named here$/ },
  },
  {
    what: "a header that says what is hidden, among others that change",
    change: when(by("stranger", isItem), ({ path }) =>
      json({ error: NOT_FOUND }, 404, {
        "CF-Ray": crypto.randomUUID(),
        "X-Visibility": path.includes(DATASET) ? "private" : "none",
      }),
    ),
    fails: { "errors.item": /by a header not named here$/ },
  },
  {
    what: "a refusal with an id of the request in its body, which cannot be told from a leak",
    change: when(by("stranger", isItem), () =>
      json({ error: NOT_FOUND, request: crypto.randomUUID() }, 404),
    ),
    fails: { "errors.item": /by the body$/ },
  },
  ...(["ETag", "Location", "Last-Modified"] as const).map((name) => ({
    what: `a refusal whose ${name} is the dataset's own`,
    change: when(by("stranger", isItem), ({ path }) =>
      json({ error: NOT_FOUND }, 404, { [name]: `"${path.length}${path.at(-1)}"` }),
    ),
    fails: { "errors.item": new RegExp(`by the ${name.toLowerCase()} header$`) },
  })),
  // errors: an answer that is no refusal to read
  ...([200, 401, 405, 429, 500] as const).map((status) => ({
    what: `a ${status} to everything a stranger asks`,
    change: when(
      ({ caller, path }) => caller === "stranger" && path !== BACKEND_DESCRIPTOR_PATH,
      () => json({ datasets: [] }, status),
    ),
    fails: Object.fromEntries(
      [
        ...(status === 200 ? [] : ["list"]),
        "item",
        "manifest",
        "git-tracked",
        "annexed",
        "object",
        "file",
        "git",
      ].map((name) => [`errors.${name}`, new RegExp(`^${status} at `)]),
    ),
  })),
  {
    what: "a list that shows a stranger the dataset, its id in escapes",
    change: when(
      by("stranger", isAnyList),
      () => new Response(`{"datasets":[{"id":"\\u0068b000001","name":""}],"nextCursor":null}`),
    ),
    fails: { "errors.list": /with another account holds restricted$/ },
  },
  {
    what: "a list that leads a stranger back to where it was",
    change: when(by("stranger", isAnyList), () =>
      json({ datasets: [{ id: SECOND, name: "" }], nextCursor: "again" }),
    ),
    fails: { "errors.list": /leads back to a page/ },
  },
  {
    what: "a list that has no end for a stranger",
    change: when(by("stranger", isAnyList), ({ query }) =>
      json({ datasets: [], nextCursor: `${Number(/cursor=(\d+)/.exec(query)?.[1] ?? 0) + 1}` }),
    ),
    fails: { "errors.list": /does not end in 1000 pages$/ },
  },
  {
    what: "a reader's list that does not hold the dataset, so another's shows nothing",
    change: when(isList, ({ query }) => list(query, [SECOND, "hb000003"])),
    fails: {},
    skips: ["errors.list"],
  },
];

describe("a backend that does what its descriptor says", () => {
  test("passes every case, and the README lists exactly those cases", async () => {
    const results = await conform(startHostB());
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    const readme = readFileSync(join(SUITE, "README.md"), "utf8");
    const listed = [...readme.matchAll(/^\| `([a-z]+\.[a-z-]+)` \| (?:`([a-z-]+)`)? ?\|/gm)];
    expect(listed.map(([, id, capability]) => ({ id, capability }))).toEqual(
      results.map(({ id, capability }) => ({
        id,
        capability: capability === "descriptor" ? undefined : capability,
      })),
    );
  });

  test("each account is asked as, and the descriptor first of all with none", async () => {
    const host = startHostB();
    await conform(host);
    expect(host.log[0]).toMatchObject({ path: BACKEND_DESCRIPTOR_PATH, caller: "anyone" });
    expect(new Set(host.log.map(({ caller }) => caller))).toEqual(
      new Set<Caller>(["anyone", "reader", "stranger"]),
    );
    expect(new Set(host.log.map(({ method }) => method))).toEqual(new Set(["GET", "HEAD"]));
    // The largest page the descriptor names, and then the smallest.
    expect(host.log.filter(isList).map(({ query }) => query)).toEqual([
      "?limit=200",
      "?limit=1",
      "?limit=1&cursor=1",
      "?limit=200",
    ]);
    // One byte of a file that may be of any size, and its bytes as they are.
    const range = host.log.find(isRange);
    expect(range?.path).toBe(`/o/${DATASET}/${KEY}`);
    expect(range?.headers.get("Range")).toBe("bytes=0-0");
    // A manifest's address with its ref and without, twice each; no address is asked as two doors.
    const manifests = host.log.filter(about(DATASET, by("stranger", using("GET", isAnyManifest))));
    expect(manifests.map(({ query }) => query).sort()).toEqual([
      "",
      "",
      `?ref=${COMMIT}`,
      `?ref=${COMMIT}`,
    ]);
    const judged = [using("HEAD", isFile), using("GET", isFile), using("HEAD", isObject)];
    for (const asked of [range, ...judged.map((one) => host.log.find(by("reader", one)))]) {
      expect(asked?.headers.get("Accept-Encoding")).toBe("identity");
    }
  });

  /** A run of host-b with `change`, which is another way of doing what its descriptor says. */
  async function expectAllPass(change: Change, descriptor?: Json): Promise<HostB> {
    const host = startHostB(change, descriptor);
    const results = await conform(host);
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    return host;
  }

  test.each([
    ["with its length in a header", () => new Response("1234567")],
    ["with no word of its length", () => new Response(streamOf("1234567"))],
  ])("may answer a range with the whole object, %s, as HTTP allows", async (_how, answer) => {
    await expectAllPass(when(isRange, answer));
  });

  test("may refuse a stranger with a 403, when it is the same for what is not there", async () => {
    await expectAllPass(({ caller, path }) =>
      caller === "stranger" && path !== BACKEND_DESCRIPTOR_PATH ? json({}, 403) : undefined,
    );
  });

  test("may not speak git's older protocol at all, to anyone", async () => {
    await expectAllPass(
      when(
        ({ path, query }) => path.endsWith("/info/refs") && query === "",
        () => json({ error: "no service" }, 400),
      ),
    );
  });

  test("may take no HEAD where the contract asks for none", async () => {
    await expectAllPass(when(using("HEAD", isItem), () => json({}, 405)));
  });

  /** A run through an edge that sets headers of its own on the n-th answer it lets through. */
  async function runBehindEdge(
    headersOf: (n: number, request: Request) => Record<string, string>,
    host = startHostB(),
  ) {
    let answered = 0;
    const results = await conform(host, {
      ...BOTH,
      fetch: async (request) => {
        const response = await fetch(request);
        const headers = new Headers(response.headers);
        for (const [name, value] of Object.entries(headersOf(answered, request))) {
          headers.set(name, value);
        }
        answered += 1;
        return new Response(response.body, { status: response.status, headers });
      },
    });
    return { results, host };
  }

  // The clock is the edge's: it ticks after so many answers, wherever in a comparison that falls.
  test.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "may have a Date that ticks after every %d answers",
    async (answers) => {
      const { results } = await runBehindEdge((n) => ({
        Date: new Date(Date.UTC(2026, 11, 25) + 1000 * Math.floor(n / answers)).toUTCString(),
      }));
      expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    },
  );

  test("may give every answer an id, a report address, a count and a time of its own", async () => {
    const { results } = await runBehindEdge((n) => ({
      "CF-Ray": `${n}-SJC`,
      "Report-To": `{"endpoints":[{"url":"https://reports.example.org/${n}"}]}`,
      "X-RateLimit-Remaining": String(5000 - n),
      "Server-Timing": `edge;dur=${n}`,
    }));
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
  });

  test.each([2, 3, 4, 5])("may give one answer in %d an age", async (every) => {
    const { results } = await runBehindEdge((n) =>
      n % every === 0 ? { Age: "12", "CF-Cache-Status": "HIT" } : ({} as Record<string, string>),
    );
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
  });

  test("may be served from another place once, which is asked about again before it is held against it", async () => {
    const isStrangersItem = ({ method, url, headers }: Request) =>
      method === "GET" &&
      isItem({ path: new URL(url).pathname } as Asked) &&
      headers.get("Authorization") === `Bearer ${STRANGER_KEY}`;
    let asked = 0;
    const { results, host } = await runBehindEdge((_n, request) => {
      if (!isStrangersItem(request)) return { "CF-Placement": "local-SJC" };
      asked += 1;
      // The first four answers change places in step with the two addresses, and then no more.
      return { "CF-Placement": asked === 2 || asked === 4 ? "remote-IAD" : "local-SJC" };
    });
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    const items = host.log.filter(by("stranger", using("GET", isItem))).map(({ path }) => path);
    const [here, unknown] = [`/api/datasets/${DATASET}`, `/api/datasets/${UNKNOWN}`];
    // In turn, and the other way round the second time.
    expect(items).toEqual([here, unknown, here, unknown, unknown, here, unknown, here]);
  });

  test("a header that settles does not hide a body that then differs", async () => {
    let asked = 0;
    const change = when(by("stranger", using("GET", isItem)), ({ path }) => {
      asked += 1;
      const isHere = path.includes(DATASET);
      const place = { "CF-Placement": asked <= 4 && isHere ? "remote-IAD" : "local-SJC" };
      return json(asked > 4 && isHere ? { error: "yours" } : { error: NOT_FOUND }, 404, place);
    });
    const results = await conform(startHostB(change));
    expect(detailOf(results, "errors.item")).toMatch(/by the body$/);
  });

  test("may tell its own reader of another dataset, where a stranger may not be told", async () => {
    await expectAllPass(when(by("reader", isPush), () => json({ yours: [DATASET] }, 403)));
  });

  test("may answer in pieces of any size", async () => {
    const inPieces = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(stream) {
          const whole = new TextEncoder().encode(text);
          // One byte, none, all but the last, and the last.
          const last = Math.max(1, whole.length - 1);
          stream.enqueue(whole.slice(0, 1));
          stream.enqueue(whole.slice(1, 1));
          stream.enqueue(whole.slice(1, last));
          stream.enqueue(whole.slice(last));
          stream.close();
        },
      });
    const results = await conform(startHostB(), {
      ...BOTH,
      fetch: async (request) => {
        const { status, headers, body } = await fetch(request);
        const text = body === null ? "" : await new Response(body).text();
        return new Response(text === "" ? null : inPieces(text), { status, headers });
      },
    });
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
  });

  test("may name a file by what is in it, in an address that names no dataset", async () => {
    const blob = `/blob/${"d".repeat(40)}`;
    const atBlob: Match = ({ path }) => path === blob;
    const described = describedWith(WITHOUT_FILES);
    const change = oneOf(
      manifestWith(0, { bytes_url: blob }),
      when(by("reader", atBlob), (asked) => bytes(asked, GIT_BYTES)),
    );
    const host = startHostB(change, described);
    const results = await conform(host);
    expect(idsOf(results, "fail")).toEqual([]);
    expect(detailOf(results, "errors.git-tracked")).toBe(
      "404 to another account, 401 to no credential",
    );
    // There is no address of another dataset to compare it with, so each way is asked once.
    expect(host.log.filter(by("stranger", atBlob))).toHaveLength(3);
    const open = startHostB(
      oneOf(
        when(atBlob, () => new Response("x")),
        change,
      ),
      described,
    );
    expect(idsOf(await conform(open), "fail")).toContain("errors.git-tracked");
  });

  test("may ask a caller with no credential for one before it refuses a push", async () => {
    await expectAllPass(when(by("anyone", isPush), () => json({}, 401)));
  });

  test("may send a reader on to where a file that git tracks is", async () => {
    const elsewhere = "/raw/events";
    await expectAllPass(
      oneOf(
        when(by("reader", isFile), () => Response.redirect(elsewhere, 307)),
        when(
          by("reader", ({ path }) => path === elsewhere),
          (asked) => bytes(asked, GIT_BYTES),
        ),
      ),
    );
  });

  test("a total that counts what is hidden passes, which the README says", async () => {
    await expectAllPass(
      when(by("stranger", isAnyList), () => json({ datasets: [], nextCursor: null, total: 2 })),
    );
    expect(readFileSync(join(SUITE, "README.md"), "utf8")).toContain(
      "A bare total cannot be judged",
    );
  });

  test("may give one of two refusals an id of the request, or an age", async () => {
    let asked = 0;
    await expectAllPass(
      when(by("stranger", isItem), () => {
        asked += 1;
        const chance = asked % 2 === 0 ? { "X-Request-Id": `${asked}`, Age: "12" } : {};
        return json({ error: NOT_FOUND }, 404, chance);
      }),
    );
  });

  test("may have an empty page in the middle of a list that a cursor leads through", async () => {
    await expectAllPass(
      when(
        (asked) => isList(asked) && asked.query === "?limit=1&cursor=1",
        () => json({ datasets: [], nextCursor: "2" }),
      ),
    );
  });

  test("may forbid its OpenAPI document to a caller it does not know", async () => {
    await expectAllPass(when(by("anyone", isOpenApi), () => json({}, 403)));
  });

  test("may be open about its OpenAPI document, in either notation", async () => {
    const open = describedWith({ "openapi.auth": "none" });
    await expectAllPass(
      when(isOpenApi, () => json({ openapi: "3.1.0" })),
      open,
    );
    await expectAllPass(
      when(isOpenApi, () => new Response("# The API\nopenapi: '3.0.3'\ninfo: {}\n")),
      open,
    );
  });

  test("may page its list by an offset", async () => {
    const readable = (caller: Caller) =>
      caller === "reader" ? [DATASET, SECOND] : [SECOND, "hb000003", "hb000004"];
    const byOffset: Change = when(isAnyList, (asked) =>
      asked.caller === "anyone"
        ? signIn(asked)
        : list(asked.query.replace("offset", "cursor"), readable(asked.caller)),
    );
    const oneAtATime = describedWith({
      "datasets.list.paging": { style: "offset", param: "offset", limit: { param: "n", max: 1 } },
    });
    const host = await expectAllPass(
      (asked) => byOffset({ ...asked, query: asked.query.replace("n=1", "limit=1") }),
      oneAtATime,
    );
    expect(host.log.filter(by("stranger", isAnyList)).map(({ query }) => query)).toEqual([
      // The shortest page, and then the list, whose pages are as short here.
      "?n=1",
      "?n=1",
      "?n=1&offset=1",
      "?n=1&offset=2",
      "?n=1&offset=3",
    ]);
  });

  test("may escape a character of an address that the contract's functions leave as it is", async () => {
    const escaped = FILE_PATH.replaceAll("-", "%2D");
    const host = await expectAllPass(
      oneOf(
        when(isNowhere, refusalOf),
        manifestWith(0, { bytes_url: escaped }),
        when(
          by("reader", ({ path }) => path === escaped),
          (asked) => bytes(asked, GIT_BYTES),
        ),
      ),
    );
    expect(host.log.some(({ path }) => path === escaped)).toBe(true);
  });

  test("may put a key beside other text in its address", async () => {
    const described = describedWith({ "routes.objects": "/o/{id}/k-{key}.object" });
    const entries = (address: (key: string) => string) =>
      ENTRIES.map((entry) => {
        const key = /\/o\/[^/]+\/(.+)$/.exec(String(entry.bytes_url))?.[1];
        return key === undefined ? entry : { ...entry, bytes_url: address(key) };
      });
    const serving = (manifest: readonly Json[]): Change =>
      oneOf(
        when(isNowhere, refusalOf),
        when(isManifest, () => json(manifest)),
        (asked) => {
          const key = /^\/o\/hb000001\/k-(.+)\.object$/.exec(asked.path)?.[1] ?? "";
          const object = ANNEXED[key];
          return object !== undefined && asked.caller === "reader"
            ? bytes(asked, object)
            : undefined;
        },
      );
    await expectAllPass(serving(entries((key) => `/o/${DATASET}/k-${key}.object`)), described);
    // The address without that text before, after or around it, and that text without a key.
    for (const tail of [KEY, `k-${KEY}`, `${KEY}.object`, "k-.object"]) {
      const host = startHostB(serving(entries(() => `/o/${DATASET}/${tail}`)), described);
      expect(detailOf(await conform(host), "objects.unknown"), tail).toMatch(
        /not an address of the objects route/,
      );
    }
  });

  test.each([
    ["no digest in it", "WORM-s7-m1700000000--recording.edf", `SHA256E-s1--${"0".repeat(64)}`],
    ["a digest of 32 digits", `MD5E-s7--${"ab".repeat(16)}.edf`, `MD5E-s7--${"0".repeat(32)}.edf`],
  ])("may name an object by a key with %s", async (_what, key, unknownKey) => {
    const { base, log } = await expectAllPass(
      oneOf(
        when(isNowhere, refusalOf),
        when(isManifest, () =>
          json([ENTRIES[0], { ...ENTRIES[2], bytes_url: `/o/${DATASET}/${key}` }]),
        ),
        when(
          by("reader", ({ path }) => path === `/o/${DATASET}/${key}`),
          (asked) => bytes(asked, "1234567"),
        ),
      ),
    );
    expect(log.some(({ path }) => path === `/o/${DATASET}/${unknownKey}`)).toBe(true);
    // The origin may be written with the slash that a browser puts after it.
    expect(idsOf(await conform({ base: `${base}/` }), "fail")).toEqual([]);
  });

  test("may leave out how a file is tracked, which makes it an annexed one", async () => {
    const { checksum_algorithm: _left, ...untold } = ENTRIES[1] as Json;
    await expectAllPass(
      oneOf(
        when(isNowhere, refusalOf),
        when(isManifest, () => json([untold, ENTRIES[2], ENTRIES[0]])),
      ),
    );
  });
});

describe("a backend that does not fails the case that asks, and no other", () => {
  test.each(ROWS.map((row) => [row.what, row] as const))("%s", async (_what, row) => {
    const host = startHostB(row.change, describedWith(row.described ?? {}));
    const results = await conform(host);
    expect(idsOf(results, "fail")).toEqual(Object.keys(row.fails));
    for (const [id, says] of Object.entries(row.fails)) {
      expect(detailOf(results, id), id).toMatch(says);
    }
    expect(idsOf(results, "skipped")).toEqual([...(row.skips ?? [])]);
  });

  test("every case of the suite is made to fail by one of the rows", async () => {
    const failed = new Set(ROWS.flatMap(({ fails }) => Object.keys(fails)));
    const ids = (await conform(startHostB())).map(({ id }) => id);
    expect(ids.filter((id) => !failed.has(id))).toEqual([]);
  });

  test("a 429 fails its case as not judged, is asked no more, and claims no leak", async () => {
    const isLimited = about(UNKNOWN, by("stranger", isItem));
    const host = startHostB(when(isLimited, () => json({}, 429, { "Retry-After": "1" })));
    const results = await conform(host);
    expect(idsOf(results, "fail")).toEqual(["errors.item"]);
    expect(detailOf(results, "errors.item")).toBe(
      "429 at GET catalog_item with another account of unknown: rate-limited, so not judged",
    );
    expect(host.log.filter(isLimited)).toHaveLength(1);
  });

  test("a redirect that goes nowhere is asked six times, and no more", async () => {
    const host = startHostB(when(isRange, ({ path }) => Response.redirect(path, 302)));
    await conform(host);
    expect(host.log.filter(isRange)).toHaveLength(6);
  });

  test("a list without an end is left after as many pages as the contract lets a client read", async () => {
    const host = startHostB(
      when(by("stranger", isAnyList), ({ query }) =>
        json({ datasets: [], nextCursor: `${Number(/cursor=(\d+)/.exec(query)?.[1] ?? 0) + 1}` }),
      ),
    );
    await conform(host);
    const asked = host.log.filter(by("stranger", isAnyList));
    expect(asked.filter(({ query }) => query.startsWith("?limit=200"))).toHaveLength(
      BACKEND_LIST_PAGES_MAX,
    );
  });

  test("an unknown id of another backend's form is the caller's mistake, and is said", async () => {
    const results = await conform(startHostB(), { ...BOTH, unknown: "nm099900" });
    expect(detailOf(results, "catalog.ids")).toBe("datasets.ids does not match unknown");
    const other = await conform(startHostB(), { ...BOTH, restricted: "nm000104" });
    expect(detailOf(other, "catalog.ids")).toBe("datasets.ids does not match restricted");
  });

  test("an answer that breaks off part way is a failure, whatever the part says", async () => {
    // In process: a server whose stream fails says so in this file's output.
    const results = await conform(startHostB(), {
      ...BOTH,
      fetch: async (request) => {
        const response = await fetch(request);
        if (!request.url.endsWith("/manifest") || !response.ok) return response;
        const whole = new Uint8Array(await response.arrayBuffer());
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(stream) {
            if (sent) stream.error(new Error(NOT_FOUND));
            else stream.enqueue(whole);
            sent = true;
          },
        });
        return new Response(body, { status: response.status });
      },
    });
    // The reader's own answer is read before anyone else's, so it is found out twice.
    expect(idsOf(results, "fail")).toEqual(["manifest.entries", "errors.manifest"]);
    expect(detailOf(results, "manifest.entries")).toBe(
      "200 at manifest, and the body broke off (Error)",
    );
  });

  test("a backend that is not there fails, and says so in one word", async () => {
    const results = await conform({ base: "http://127.0.0.1:1" });
    expect(idsOf(results, "fail")).toEqual(["descriptor.answers"]);
    expect(idsOf(results, "skipped")).toEqual(DEPEND_ON_ANSWER);
    expect(detailOf(results, "descriptor.answers")).toMatch(/^no answer at .* \([\w.-]+\)$/);
  });

  test("no detail holds more of a backend's text than the README says", async () => {
    const deep: Json = {};
    let inner = deep;
    for (let depth = 0; depth < 400; depth++) {
      const next: Json = {};
      inner[`level-${depth}`] = next;
      inner = next;
    }
    inner.end = "https://deep.example.org";
    const long = Object.fromEntries([..."abcdefg"].map((letter) => [letter.repeat(40), deep]));
    const results = await conform(startHostB(undefined, { ...DESCRIPTOR, ...long }));
    const words = detailOf(results, "descriptor.words") ?? "";
    expect(words.replace(/^.*?: /, "").replaceAll(", ", "")).toHaveLength(200);
    const place = /at (.*)$/.exec(detailOf(results, "descriptor.paths") ?? "")?.[1];
    expect(place).toHaveLength(200);
    expect(place).toMatch(/^\/g{40}\/level-0\/.*\.\.\.$/);
    // A name one character longer is not repeated at all.
    const longer = startHostB(undefined, { ...DESCRIPTOR, ["h".repeat(41)]: 1 });
    expect(detailOf(await conform(longer), "descriptor.words")).toEndWith(": (no plain word)");
    expect(readFileSync(join(SUITE, "README.md"), "utf8")).toContain("At most 200 characters");
  });
});

describe("what the suite reads of an answer is bounded, exactly", () => {
  const MIB = 1024 * 1024;

  /** `text` and spaces after it up to `length` bytes, a mebibyte at a time. */
  function padded(text: string, length: number, cancel = () => {}): ReadableStream<Uint8Array> {
    let left = length - text.length;
    return new ReadableStream({
      start: (stream) => stream.enqueue(new TextEncoder().encode(text)),
      pull(stream) {
        if (left > 0) stream.enqueue(ONE_MEBIBYTE.subarray(0, Math.min(left, MIB)));
        else stream.close();
        left -= MIB;
      },
      cancel,
    });
  }

  /** A run whose reader is given `text` padded to `length` where `matches`, without a network. */
  async function runWith(
    matches: (request: Request) => boolean,
    text: string,
    length: number,
    cancel?: () => void,
  ) {
    return conform(startHostB(), {
      ...BOTH,
      fetch: async (request) =>
        matches(request) && request.headers.get("Authorization") === `Bearer ${READER_KEY}`
          ? new Response(padded(text, length, cancel))
          : fetch(request),
    });
  }

  test("the descriptor, at 65,536 bytes", async () => {
    const text = JSON.stringify(DESCRIPTOR).padEnd(BACKEND_DESCRIPTOR_MAX_BYTES);
    const headers = { "Cache-Control": "no-store", "X-Nemar-Api-Version": "2.4.0" };
    const results = await conform(
      startHostB(when(isDescriptor, () => new Response(text, { headers }))),
    );
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    // One more is a row of the table above.
  });

  test("a manifest, at 128 MiB", async () => {
    const isWhole = ({ url, method }: Request) => url.endsWith("/manifest") && method === "GET";
    const text = JSON.stringify(ENTRIES);
    const fits = await runWith(isWhole, text, 128 * MIB);
    expect(detailOf(fits, "manifest.entries")).toBe("200, 3 entries");
    const tooLong = await runWith(isWhole, text, 128 * MIB + 1);
    expect(detailOf(tooLong, "manifest.entries")).toBe(
      "200 at manifest, longer than the 134217728 bytes the suite reads",
    );
  }, 60_000);

  test("any other answer, at 16 MiB", async () => {
    const isTheItem = ({ url }: Request) => url.endsWith(`/api/datasets/${DATASET}`);
    const fits = await runWith(isTheItem, "{}", 16 * MIB);
    expect(detailOf(fits, "catalog.item")).toBe("200");
    let letGo = 0;
    const tooLong = await runWith(isTheItem, "{}", 32 * MIB, () => {
      letGo += 1;
    });
    // The rest of a body that is too long is not read.
    expect(letGo).toBeGreaterThan(0);
    expect(detailOf(tooLong, "catalog.item")).toBe(
      "200 at catalog_item, longer than the 16777216 bytes the suite reads",
    );
    const byOne = await runWith(isTheItem, "{}", 16 * MIB + 1);
    expect(idsOf(byOne, "fail")).toContain("catalog.item");
  }, 60_000);

  test("two refusals that are too long to compare are not one answer", async () => {
    const results = await conform(startHostB(), {
      ...BOTH,
      fetch: async (request) =>
        isItem({ path: new URL(request.url).pathname } as Asked) &&
        request.headers.get("Authorization") === `Bearer ${STRANGER_KEY}`
          ? new Response(padded("", 16 * MIB + 1), { status: 404 })
          : fetch(request),
    });
    expect(detailOf(results, "errors.item")).toMatch(/by a body longer than the 16777216 bytes/);
  }, 60_000);
});

describe("a run never hangs", () => {
  const never = () => new Promise<Response>(() => {});

  test("a request that is never answered fails its case, and the run goes on", async () => {
    // A `fetch` that does not listen to the request's signal, which is all the suite can count on.
    const results = await conform(startHostB(), {
      ...BOTH,
      requestTimeoutMs: 500,
      fetch: (request) =>
        request.url.endsWith(`/api/datasets/${UNKNOWN}`) ? never() : fetch(request),
    });
    expect(detailOf(results, "catalog.unknown")).toBe(
      "no whole answer at catalog_item of unknown in 500 ms",
    );
    expect(idsOf(results, "fail")).toEqual(["catalog.unknown", "errors.item"]);
    expect(idsOf(results, "skipped")).toEqual([]);
  });

  /** A run in which the OpenAPI document, read by its reader, is this body. */
  const withDocument = (body: () => ReadableStream<Uint8Array>) =>
    conform(startHostB(), {
      ...BOTH,
      requestTimeoutMs: 500,
      fetch: async (request) =>
        request.url.endsWith("/api/openapi.json") && request.headers.has("Authorization")
          ? new Response(body())
          : fetch(request),
    });
  const LATE = "no whole answer at openapi.path in 500 ms";

  test.each([
    ["no byte", 0],
    ["one byte", 1],
  ])(
    "chunks of %s that are always there do not keep the clock from being read",
    async (_w, size) => {
      let cancelled = false;
      // No timer runs while each read is answered at once.
      const results = await withDocument(
        () =>
          new ReadableStream({
            pull: (stream) => stream.enqueue(new Uint8Array(size)),
            cancel: () => {
              cancelled = true;
            },
          }),
      );
      expect(detailOf(results, "descriptor.openapi")).toBe(LATE);
      expect(idsOf(results, "fail")).toEqual(["descriptor.openapi"]);
      expect(cancelled).toBe(true);
    },
  );

  test("a body that drips on is let go of when its time is up, so nothing is read after it", async () => {
    let read = 0;
    let cancelled = 0;
    const results = await withDocument(
      () =>
        new ReadableStream(
          {
            async pull(stream) {
              await Bun.sleep(5);
              if (cancelled > 0) return;
              read += 1;
              stream.enqueue(new Uint8Array(1));
            },
            cancel() {
              cancelled = read;
            },
          },
          { highWaterMark: 0 },
        ),
    );
    expect(detailOf(results, "descriptor.openapi")).toBe(LATE);
    expect(cancelled).toBeGreaterThan(0);
    expect(read).toBe(cancelled);
  });

  test("an answer that comes after its time is let go of unread", async () => {
    let pulled = 0;
    let cancelled = false;
    let answer = (_response: Response) => {};
    const late = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const results = await conform(startHostB(), {
      ...BOTH,
      requestTimeoutMs: 500,
      fetch: (request) =>
        request.url.endsWith("/api/openapi.json") && request.headers.has("Authorization")
          ? late
          : fetch(request),
    });
    expect(detailOf(results, "descriptor.openapi")).toBe(LATE);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          pulled += 1;
          stream.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    answer(new Response(body));
    await Bun.sleep(0);
    expect({ pulled, cancelled }).toEqual({ pulled: 0, cancelled: true });
  });

  test("a body that stops arriving is held to the same deadline, and its request is told", async () => {
    let told = false;
    let cancelled = false;
    const results = await conform(startHostB(), {
      ...BOTH,
      requestTimeoutMs: 500,
      fetch: async (request) => {
        if (!request.url.endsWith(`/api/datasets/${DATASET}`)) return fetch(request);
        request.signal.addEventListener("abort", () => {
          told = true;
        });
        return new Response(
          new ReadableStream({
            start: (stream) => stream.enqueue(new Uint8Array([123])),
            cancel: () => {
              cancelled = true;
            },
          }),
          { status: request.headers.has("Authorization") ? 200 : 401 },
        );
      },
    });
    expect(detailOf(results, "catalog.item")).toBe("no whole answer at catalog_item in 500 ms");
    expect({ told, cancelled }).toEqual({ told: true, cancelled: true });
  });

  test("the run's own deadline fails the case it falls in, and no later one is asked", async () => {
    let asked = 0;
    const results = await conform(startHostB(), {
      ...BOTH,
      runTimeoutMs: 300,
      // In process, so that nothing but the request that hangs takes any time.
      fetch: async (request) => {
        asked += 1;
        if (request.url.includes("/api/")) return never();
        const headers = { "Cache-Control": "no-store", "X-Nemar-Api-Version": "2.4.0" };
        return json(DESCRIPTOR, 200, headers);
      },
    });
    // The first request under /api/ is for the OpenAPI document.
    expect(idsOf(results, "fail")).toEqual(["descriptor.openapi"]);
    expect(detailOf(results, "descriptor.openapi")).toBe(
      "the run's 300 ms were over before openapi.path had answered",
    );
    const later = results.slice(results.findIndex(({ id }) => id === "descriptor.openapi") + 1);
    expect(later.length).toBeGreaterThan(20);
    expect(new Set(later.map(({ outcome, detail }) => `${outcome}: ${detail}`))).toEqual(
      new Set(["skipped: not asked: the run's deadline had passed"]),
    );
    expect(asked).toBe(4);
  });

  test("a backend that answers at once is stopped by it too", async () => {
    const start = performance.now();
    let asked = 0;
    const results = await conform(startHostB(), {
      ...BOTH,
      runTimeoutMs: 400,
      // In process, and the second answer slow to compute: no timer runs while it is.
      fetch: async () => {
        asked += 1;
        while (asked === 2 && performance.now() < start + 450);
        return json(DESCRIPTOR);
      },
    });
    // The second answer came too late, though no timer said so, and nothing is asked after it.
    expect(detailOf(results, "descriptor.head")).toMatch(/^the run's 400 ms were over/);
    expect(asked).toBe(2);
    expect(idsOf(results, "skipped").at(-1)).toBe("errors.git");
  });

  test("a deadline that is no time at all, or more than a timer takes, is refused", async () => {
    for (const wrong of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
      for (const name of ["requestTimeoutMs", "runTimeoutMs"]) {
        const run = conform({ base: "http://127.0.0.1:1" }, { [name]: wrong });
        expect(await run.then(String, ({ message }: Error) => message), `${wrong}`).toStartWith(
          `${name} must be more than 0`,
        );
      }
    }
  });
});

describe("what a backend does not declare, and what a run was not given", () => {
  test("a capability that is not declared has no result", async () => {
    const { catalog_list, catalog_item } = DESCRIPTOR.routes as Json;
    const results = await conform(
      startHostB(undefined, {
        ...DESCRIPTOR,
        capabilities: ["catalog"],
        routes: { catalog_list, catalog_item },
      }),
    );
    expect(idsOf(results, "pass")).toEqual(results.map(({ id }) => id));
    expect(new Set(results.map(({ capability }) => capability))).toEqual(
      new Set(["descriptor", "catalog"]),
    );
  });

  test("a route that is optional and not given has no case of its own", async () => {
    const ids = async (described: Record<string, unknown>) =>
      (await conform(startHostB(undefined, describedWith(described)))).map(({ id }) => id);
    const all = await ids({});
    expect(all.filter((id) => id !== "errors.file")).toEqual(await ids(WITHOUT_FILES));
    // The address of a file is all that names the ref, and the case says that it went without.
    const noFiles = await conform(startHostB(undefined, describedWith(WITHOUT_FILES)));
    expect(detailOf(noFiles, "errors.manifest")).toMatch(/^404 .*; its ref is not known$/);
    const noRef = { "routes.manifest": "/api/datasets/{id}/manifest" };
    expect(all.filter((id) => id !== "manifest.ref")).toEqual(await ids(noRef));
  });

  test("with no credential at all, what needs one is skipped and nothing fails", async () => {
    const results = await conform(startHostB(), {});
    expect(idsOf(results, "fail")).toEqual([]);
    expect(idsOf(results, "pass")).toEqual([
      ...["answers", "parses", "version", "words", "capabilities", "paths", "headers", "head"].map(
        (name) => `descriptor.${name}`,
      ),
      "catalog.ids",
      "git.sign-in",
      "git.no-push-anonymous",
    ]);
    expect(detailOf(results, "catalog.item")).toBe("401 at catalog_item: needs a credential");
    expect(detailOf(results, "descriptor.openapi")).toBe(
      "401 without a credential, and with one: needs a credential",
    );
  });

  test("the errors cases need both accounts: one alone shows nothing", async () => {
    for (const given of [
      { credential: BOTH.credential },
      { otherCredential: BOTH.otherCredential },
    ]) {
      const results = await conform(startHostB(), given);
      const errors = results.filter(({ id }) => id.startsWith("errors."));
      expect(errors).toHaveLength(8);
      for (const { outcome, detail } of errors) {
        expect(outcome).toBe("skipped");
        expect(detail).toMatch(/^needs the (git )?credentials of a reader and of another account$/);
      }
    }
  });

  test("a key as the API takes it is not tried on git, which sends another form of it", async () => {
    const only = ({ header, value }: ConformanceCredential) => ({ header, value });
    const host = startHostB();
    const results = await conform(host, {
      credential: only(BOTH.credential),
      otherCredential: only(BOTH.otherCredential),
    });
    expect(idsOf(results, "fail")).toEqual([]);
    expect(idsOf(results, "skipped")).toEqual(["git.advertisement", "git.no-push", "errors.git"]);
    const onGit = host.log.filter(({ path }) => path.startsWith("/git/"));
    expect(onGit.filter(({ headers }) => headers.has("Authorization"))).toEqual([]);
    // Sent in the API's form, a real git route refuses it.
    const { credential } = BOTH;
    const wrong = await conform(host, {
      ...BOTH,
      credential: { ...credential, git: only(credential) },
    });
    expect(detailOf(wrong, "git.advertisement")).toBe("401 at git-upload-pack, not 200");
  });

  test("a refused credential is a failure, not a missing one", async () => {
    const results = await conform(startHostB(), { credential: account("not-a-key") });
    expect(detailOf(results, "catalog.item")).toBe("401 at catalog_item, not 200");
    expect(idsOf(results, "fail")).toContain("catalog.item");
  });

  test("a dataset with no file of one kind skips the cases that need it", async () => {
    const without = (entries: readonly Json[]) =>
      oneOf(
        when(isNowhere, refusalOf),
        when(isManifest, () => json(entries)),
      );
    expect(idsOf(await conform(startHostB(without(ENTRIES.slice(1)))), "skipped")).toEqual([
      "manifest.ref",
      "manifest.git-tracked",
      "manifest.git-tracked-read",
      "errors.git-tracked",
      "errors.file",
    ]);
    expect(idsOf(await conform(startHostB(without(ENTRIES.slice(0, 1)))), "skipped")).toEqual([
      "manifest.annexed",
      "objects.range",
      "objects.unknown",
      "errors.annexed",
      "errors.object",
    ]);
    const emptyAlone = await conform(startHostB(without(ENTRIES.slice(0, 2))));
    expect(idsOf(emptyAlone, "skipped")).toEqual(["objects.range"]);
    expect(detailOf(emptyAlone, "objects.range")).toMatch(/no annexed file with bytes in it$/);
  });
});

describe("the current state is the one the item names, when the descriptor says that it does", () => {
  const described = describedWith({
    "routes.manifest": "/m/{id}/{ref}",
    "datasets.current_ref": "/latest",
  });
  const item = when(about(DATASET, by("reader", isItem)), () =>
    json({ id: DATASET, latest: "v2" }),
  );
  const serveManifest: Change = oneOf(
    item,
    when(
      by("reader", ({ path }) => path === `/m/${DATASET}/v2`),
      () => json(ENTRIES),
    ),
  );

  test("the manifest is asked at that ref, for everyone else and an unknown id too", async () => {
    const host = startHostB(serveManifest, described);
    const results = await conform(host);
    expect(idsOf(results, "pass")).toEqual(results.map(({ id }) => id));
    expect(
      new Set(host.log.map(({ path }) => path).filter((path) => path.startsWith("/m/"))),
    ).toEqual(new Set([`/m/${DATASET}/v2`, `/m/${UNKNOWN}/v2`]));
  });

  test("a route that takes the ref as a query is asked at the item's, and at none there is", async () => {
    const asQuery = describedWith({ "datasets.current_ref": "/latest" });
    const atRef = when(isManifest, ({ query }) => (query === "?ref=v2" ? json(ENTRIES) : absent()));
    const host = startHostB(oneOf(item, atRef), asQuery);
    const results = await conform(host);
    expect(idsOf(results, "pass")).toEqual(results.map(({ id }) => id));
    expect(host.log.filter(isManifest).map(({ query }) => query)).toContain(
      "?ref=conformance-no-such-ref",
    );
    expect(detailOf(results, "errors.manifest")).toBe(
      "404 to another account, 401 to no credential",
    );
    // And without its ref, which such a client never asks.
    const leak = when(
      (asked) => about(DATASET, by("stranger", isAnyManifest))(asked) && asked.query === "",
      () => json(ENTRIES),
    );
    const leaking = await conform(startHostB(oneOf(leak, item, atRef), asQuery));
    expect(idsOf(leaking, "fail")).toEqual(["errors.manifest"]);
    expect(detailOf(leaking, "errors.manifest")).toMatch(/^200 at GET manifest without a ref/);
  });

  test("a pointer into the item of a backend with no catalog names nothing", async () => {
    const { manifest } = described.routes as Json;
    const results = await conform(
      startHostB(serveManifest, {
        ...described,
        capabilities: ["manifest"],
        routes: { manifest },
      }),
    );
    expect(idsOf(results, "fail")).toEqual(["manifest.entries", "errors.manifest"]);
    expect(detailOf(results, "manifest.entries")).toMatch(/no catalog to read it from$/);
  });

  test("an item with no ref where the pointer says fails, and an item that was not read skips", async () => {
    const wrong = describedWith({
      "routes.manifest": "/m/{id}/{ref}",
      "datasets.current_ref": "/latest_version",
    });
    const results = await conform(startHostB(serveManifest, wrong));
    expect(idsOf(results, "fail")).toEqual(["manifest.entries", "errors.manifest"]);
    expect(detailOf(results, "manifest.entries")).toMatch(/no_current_ref/);
    const noItem = await conform(startHostB(when(by("reader", isItem), absent), described));
    expect(idsOf(noItem, "fail")).toEqual(["catalog.item"]);
    expect(detailOf(noItem, "manifest.entries")).toBe("needs catalog.item");
  });
});

describe("the errors cases may ask about another dataset, that everyone may not read", () => {
  /** Anyone reads `DATASET` here; `SECOND` is the reader's alone, with files of its own. */
  const secondOf = (text: unknown) =>
    JSON.parse(JSON.stringify(text).replaceAll(DATASET, SECOND)) as Json[];
  const SECOND_ENTRIES = secondOf(ENTRIES);
  const isRef = ({ query }: Asked) => query === "" || query === `?ref=${COMMIT}`;
  const openDataset: Change = (asked) => {
    const { path, caller } = asked;
    if (path === "/api/datasets") {
      return list(asked.query, caller === "reader" ? [DATASET, SECOND] : [DATASET]);
    }
    if (path.includes(SECOND) && caller === "reader") {
      if (isItem(asked)) return json({ id: SECOND, name: "Hidden" });
      if (isAnyManifest(asked)) return isRef(asked) ? json(SECOND_ENTRIES) : absent();
      return hostB({ ...asked, path: path.replace(SECOND, DATASET) }, DESCRIPTOR);
    }
    const isOpen = path.includes(DATASET) && !isPush(asked);
    return isOpen ? hostB({ ...asked, caller: "reader" }, DESCRIPTOR) : undefined;
  };
  const given = { ...BOTH, restricted: SECOND };

  test("one run then passes everything, and without it the errors cases fail", async () => {
    const results = await conform(startHostB(openDataset), given);
    expect(results.filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    const itself = await conform(startHostB(openDataset));
    expect(idsOf(itself, "fail")).toEqual([
      "git.sign-in",
      ...["list", "item", "manifest", "git-tracked", "annexed", "object", "file", "git"].map(
        (name) => `errors.${name}`,
      ),
    ]);
  });

  test("objects whose dataset has no manifest to be found in fail for that one too", async () => {
    const results = await conform(startHostB(openDataset, describedWith(WITHOUT_MANIFEST)), given);
    expect(detailOf(results, "errors.object")).toBe(
      "manifest is not declared, so no file is known to ask for",
    );
  });

  test("a leak of that one is found, though the other is everyone's", async () => {
    const leak = when(
      by("anyone", ({ path }) => path.startsWith(`/o/${SECOND}/`)),
      () => new Response("x"),
    );
    const results = await conform(startHostB(oneOf(leak, openDataset)), given);
    expect(idsOf(results, "fail")).toEqual(["errors.annexed", "errors.object"]);
  });

  test.each([
    ["items", isItem, "errors.item"],
    ["objects", isObject, "errors.object"],
  ] as const)(
    "a cache of its %s is found out, though nothing else has its reader ask for them",
    async (_what, matches, id) => {
      const held = new Set<string>();
      const cache: Change = (asked) => {
        if (!about(SECOND, using("GET", matches))(asked)) return undefined;
        const isHit = held.has(asked.path);
        if (asked.caller === "reader") held.add(asked.path);
        return isHit ? openDataset({ ...asked, caller: "reader" }) : undefined;
      };
      const results = await conform(startHostB(oneOf(cache, openDataset)), given);
      expect(idsOf(results, "fail")).toContain(id);
    },
  );

  const refusedAs = (status: number, matches: Match) =>
    oneOf(
      when(about(SECOND, by("reader", matches)), () => json({ error: NOT_FOUND }, status)),
      openDataset,
    );
  const NO_FILES = ["errors.git-tracked", "errors.annexed", "errors.object", "errors.file"];

  test.each([403, 404])(
    "a route that refuses its reader with a %d too is skipped, and is no pass",
    async (status) => {
      const results = await conform(startHostB(refusedAs(status, isAnyManifest)), given);
      expect(idsOf(results, "fail")).toEqual([]);
      expect(idsOf(results, "skipped")).toEqual(["errors.manifest", ...NO_FILES]);
      expect(detailOf(results, "errors.manifest")).toBe(
        `${status} at manifest to its reader too, so another's refusal shows nothing`,
      );
    },
  );

  test("a reader who is answered neither way is a failure", async () => {
    const results = await conform(startHostB(refusedAs(500, isAnyManifest)), given);
    expect(idsOf(results, "fail")).toEqual(["errors.manifest", ...NO_FILES]);
    expect(detailOf(results, "errors.manifest")).toBe(
      "500 at manifest to the reader of restricted",
    );
  });

  test("a leak is a failure even where the reader is refused", async () => {
    const leak = when(about(SECOND, by("stranger", isItem)), () => json({ id: SECOND }));
    const results = await conform(startHostB(oneOf(leak, refusedAs(404, isItem))), given);
    expect(idsOf(results, "fail")).toEqual(["errors.item"]);
  });

  test("its current state is read from its own item, when the descriptor says so", async () => {
    const described = describedWith({
      "routes.manifest": "/m/{id}/{ref}",
      "datasets.current_ref": "/latest",
    });
    const itemOf = (id: string, latest: string | null) =>
      when(about(id, by("reader", isItem)), () => json({ id, latest }));
    const manifests = when(
      ({ path, caller }) =>
        path === `/m/${DATASET}/v2` || (caller === "reader" && path === `/m/${SECOND}/v7`),
      ({ path }) => json(path.includes(SECOND) ? SECOND_ENTRIES : ENTRIES),
    );
    const host = startHostB(
      oneOf(itemOf(DATASET, "v2"), itemOf(SECOND, "v7"), manifests, openDataset),
      described,
    );
    expect((await conform(host, given)).filter(({ outcome }) => outcome !== "pass")).toEqual([]);
    expect(host.log.some(({ path }) => path === `/m/${UNKNOWN}/v7`)).toBe(true);
    const noState = startHostB(
      oneOf(itemOf(DATASET, "v2"), itemOf(SECOND, null), manifests, openDataset),
      described,
    );
    const results = await conform(noState, given);
    expect(idsOf(results, "fail")).toEqual([]);
    expect(idsOf(results, "skipped")).toEqual(["errors.manifest", ...NO_FILES]);
    expect(detailOf(results, "errors.manifest")).toMatch(/^restricted has no current state/);
    const noItem = startHostB(
      oneOf(itemOf(DATASET, "v2"), when(about(SECOND, isItem), refusalOf), manifests, openDataset),
      described,
    );
    expect(idsOf(await conform(noItem, given), "skipped")).toEqual([
      "errors.item",
      "errors.manifest",
      ...NO_FILES,
    ]);
  });
});

describe("a credential goes to the backend's own origin and nowhere else", () => {
  /** Another origin that serves bytes to anyone, and remembers who asked for what. */
  function startStore(): { base: string; seen: { path: string; key: string | null }[] } {
    const seen: { path: string; key: string | null }[] = [];
    const base = serve((request) => {
      seen.push({
        path: new URL(request.url).pathname,
        key: request.headers.get("Authorization"),
      });
      if (request.method === "HEAD") {
        return new Response(null, { headers: { "Content-Length": "7" } });
      }
      const headers = { "Content-Range": "bytes 0-0/7" };
      return new Response("1", { status: 206, headers });
    });
    return { base, seen };
  }

  test("not with an absolute bytes_url of another origin, though it is with one of its own", async () => {
    const store = startStore();
    let own = "";
    const host = startHostB(
      when(
        (asked) => isManifest(asked) && !isNowhere(asked),
        () =>
          json([
            { ...ENTRIES[0], bytes_url: `${own}${ENTRIES[0]?.bytes_url}` },
            { ...ENTRIES[2], bytes_url: `${store.base}/o/${DATASET}/${KEY}` },
          ]),
      ),
    );
    own = host.base;
    const results = await conform(host);
    expect(store.seen).toEqual([{ path: `/o/${DATASET}/${KEY}`, key: null }]);
    expect(detailOf(results, "manifest.annexed")).toBe("200");
    expect(detailOf(results, "manifest.git-tracked")).toBe("200");
    // The path is one of the objects route's, and the origin is not the backend's.
    expect(idsOf(results, "fail")).toEqual(["objects.range", "objects.unknown", "errors.object"]);
    // Who may read another origin's bytes is not this backend's to answer for.
    expect(idsOf(results, "skipped")).toEqual(["errors.annexed"]);
  });

  test("not with a redirect to another origin, which is followed without it", async () => {
    const store = startStore();
    const host = startHostB(
      when(by("reader", about(KEY, isObject)), () =>
        Response.redirect(`${store.base}/store/first`, 302),
      ),
    );
    const results = await conform(host);
    expect(store.seen).toEqual([{ path: "/store/first", key: null }]);
    expect(detailOf(results, "objects.range")).toBe("302, then 206");
    expect(idsOf(results, "fail")).toEqual([]);
  });

  test("a redirect is read from where it was given, on this origin or the next", async () => {
    const seen: string[] = [];
    const store = serve((request) => {
      const { pathname } = new URL(request.url);
      seen.push(pathname);
      // Relative to its own address, on the other origin.
      if (pathname === "/store/first") {
        return new Response(null, { status: 307, headers: { Location: "second" } });
      }
      return new Response(null, { headers: { "Content-Length": "0" } });
    });
    const host = startHostB(
      when(by("reader", about(EMPTY_KEY, isObject)), () =>
        Response.redirect(`${store}/store/first`, 302),
      ),
    );
    const results = await conform(host);
    expect(seen.slice(0, 2)).toEqual(["/store/first", "/store/second"]);
    expect(detailOf(results, "manifest.annexed")).toBe("302, then 307, then 200");
  });

  test("a base that is more than an origin is refused before anything is asked", async () => {
    const { base, log } = startHostB();
    for (const wrong of [`${base}/nemar`, base.replace("//", "//user:pass@"), "nemar.org", ""]) {
      const run = conform({ base: wrong });
      expect(await run.then(String, (error: Error) => error.name), wrong).toBe("TypeError");
    }
    expect(log).toEqual([]);
  });
});

test("a fetch that answers no Response", async () => {
  const run = runBackendConformance({
    base: "https://api.example.org",
    dataset: DATASET,
    unknown: UNKNOWN,
    fetch: async () => undefined as unknown as Response,
  });
  expect(await run.then(String, (error: Error) => error.name)).toBe("TypeError");
});

describe("a manifest entry is what the data plane's own schema says", () => {
  const changes: readonly Json[] = [
    {},
    { path: "" },
    { path: undefined },
    { size: -1 },
    { size: 1.5 },
    { size: 0 },
    { size: 2 ** 53 },
    { size: "20" },
    { size: undefined },
    { bytes_url: "" },
    { bytes_url: null },
    { checksum: 7 },
    { checksum: undefined },
    { checksum_algorithm: null },
    { checksum_algorithm: undefined },
    { url: null },
    { url: 7 },
    { error: "unavailable" },
    { error: false },
    { more: { of: "anything" } },
  ];

  const named = (change: Json) =>
    JSON.stringify(change, (_key, value) => (value === undefined ? "(absent)" : value));

  test.each(changes.map((change) => [named(change), change] as const))(
    "%s",
    async (_what, change) => {
      const entry = JSON.parse(JSON.stringify({ ...ENTRIES[1], ...change }));
      // Serialization drops a member that is undefined, so take it off here as well.
      for (const [key, value] of Object.entries(change)) if (value === undefined) delete entry[key];
      const results = await conform(startHostB(when(isManifest, () => json([entry]))));
      const { success } = dataPlaneManifestEntrySchema.safeParse(entry);
      expect(idsOf(results, "fail").includes("manifest.entries")).toBe(!success);
    },
  );
});

describe("the command", () => {
  async function command(
    argv: readonly string[],
    env: Record<string, string> = {},
    send?: (request: Request) => Promise<Response>,
  ): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    const code = await main(argv, env, (line) => lines.push(line), send);
    for (const line of lines) {
      for (const key of [READER_KEY, STRANGER_KEY]) expect(line).not.toContain(key);
    }
    return { code, lines };
  }
  const argvFor = (base: string) => ["--base", base, "--dataset", DATASET, "--unknown", UNKNOWN];
  const KEYS = {
    NEMAR_CONFORMANCE_KEY: READER_KEY,
    NEMAR_CONFORMANCE_OTHER_KEY: STRANGER_KEY,
  };

  test("prints a line for each case, how access control fared and the counts, and exits 0", async () => {
    const host = startHostB();
    const { code, lines } = await command(argvFor(host.base), KEYS);
    expect(code).toBe(0);
    const results = await conform(host);
    expect(lines).toHaveLength(results.length + 3);
    for (const [at, { id, detail }] of results.entries()) {
      expect(lines[at]).toMatch(/^pass /);
      expect(lines[at]?.split(/\s+/)[1]).toBe(id);
      expect(lines[at]?.endsWith(detail)).toBe(true);
    }
    expect(lines.slice(-3)).toEqual([
      "access control was tested by all 8 errors cases",
      expect.stringMatching(
        /^the other key was not checked, and a mistyped one can pass: run this/,
      ),
      `${results.length} passed, 0 failed, 0 skipped`,
    ]);
  });

  test.each([
    ["no key", {}],
    ["the reader's alone", { NEMAR_CONFORMANCE_KEY: READER_KEY }],
    ["an empty one for the other", { ...KEYS, NEMAR_CONFORMANCE_OTHER_KEY: "" }],
  ])("with %s it says that access control was not tested, and still exits 0", async (_w, env) => {
    const { code, lines } = await command(argvFor(startHostB().base), env);
    expect(code).toBe(0);
    expect(lines.at(-2)).toStartWith(
      "access control was NOT tested: no errors case was asked, which takes both",
    );
    // Nothing was asked with it.
    expect(lines.filter((line) => line.includes("the other key was not checked"))).toEqual([]);
    expect(lines.at(-1)).toMatch(/^\d+ passed, 0 failed, [1-9]\d* skipped$/);
  });

  test("a run that skips some of the errors cases says how many", async () => {
    const annexedOnly = when(
      (asked) => isManifest(asked) && asked.query === "",
      () => json(ENTRIES.slice(1)),
    );
    const { lines } = await command(argvFor(startHostB(annexedOnly).base), KEYS);
    expect(lines.at(-3)).toBe(
      "access control was tested in part: 2 of 8 errors cases were skipped",
    );
  });

  test("a mistyped other key can pass, and checking it as the README says finds it out", async () => {
    // A backend that answers a key it does not know with a 404, as it answers a stranger.
    const change: Change = (asked) =>
      asked.caller === "anyone" && asked.headers.has("Authorization") && !isPush(asked)
        ? absent()
        : undefined;
    const mistyped = { ...KEYS, NEMAR_CONFORMANCE_OTHER_KEY: "mistyped" };
    const { code, lines } = await command(argvFor(startHostB(change).base), mistyped);
    expect(code).toBe(0);
    expect(lines.at(-2)).toStartWith("the other key was not checked, and a mistyped one can pass");
    const check = await command(argvFor(startHostB(change).base), {
      NEMAR_CONFORMANCE_KEY: "mistyped",
    });
    expect(check.lines.find((line) => line.includes("catalog.item"))).toMatch(/^fail /);
    expect(check.code).toBe(1);
  });

  test("the restricted dataset is the one the errors cases ask about", async () => {
    const host = startHostB();
    await command([...argvFor(host.base), "--restricted", SECOND], KEYS);
    const asked = host.log.filter(by("stranger", isItem)).map(({ path }) => path);
    expect(new Set(asked)).toEqual(
      new Set([`/api/datasets/${SECOND}`, `/api/datasets/${UNKNOWN}`]),
    );
  });

  test("exits 1 when a case fails", async () => {
    const push = when(isPush, () => new Response("001f# service=git-receive-pack\n"));
    const { code, lines } = await command(argvFor(startHostB(push).base), KEYS);
    expect(code).toBe(1);
    expect(lines.filter((line) => line.startsWith("fail"))).toHaveLength(2);
    expect(lines.at(-1)).toMatch(/ passed, 2 failed, 0 skipped$/);
  });

  test("the time limits are given in seconds, one for a request and one for the run", async () => {
    let answer = () => {};
    const slow = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const base = serve(async () => {
      await slow;
      return new Response("late");
    });
    const failure = async (...limits: string[]) =>
      (await command([...argvFor(base), ...limits], KEYS)).lines.find((l) => l.startsWith("fail"));
    expect(await failure("--request-timeout", "0.05")).toEndWith(
      "no whole answer at the descriptor's path in 50 ms",
    );
    expect(await failure("--run-timeout", "0.04")).toEndWith(
      "the run's 40 ms were over before the descriptor's path had answered",
    );
    answer();
  });

  test("a redirect is not followed on the way, so no other origin is asked with the key", async () => {
    const seen: string[] = [];
    const other = serve((request) => {
      seen.push(request.url);
      return new Response("[]");
    });
    const host = startHostB(when(isManifest, () => Response.redirect(`${other}/m`, 302)));
    const { lines } = await command(argvFor(host.base), KEYS);
    expect(lines.find((line) => line.includes("manifest.entries"))).toMatch(/^fail .*302 at/);
    expect(seen).toEqual([]);
  });

  test("http is for this machine, by any of its names", async () => {
    const asked: string[] = [];
    const send = async (request: Request) => {
      asked.push(new URL(request.url).origin);
      return absent();
    };
    const local = ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"];
    for (const base of [...local, "https://api.example.org"]) {
      expect((await command(argvFor(base), KEYS, send)).code, base).toBe(1);
    }
    expect([...new Set(asked)]).toEqual([...local, "https://api.example.org"]);
  });

  test("bad arguments exit 2, say which, and repeat no value", async () => {
    const { base, log } = startHostB();
    const good = argvFor(base);
    const OPTION = "an option is not known, or has no value";
    const REQUIRED = "--base, --dataset and --unknown are all required";
    const ORIGIN = "--base must be a bare origin, as https://api.example.org";
    const HTTPS = "--base must be https, or http on this machine";
    const wrong: { argv: string[]; env?: Record<string, string>; why: string }[] = [
      { argv: [], why: REQUIRED },
      { argv: good.slice(2), why: REQUIRED },
      { argv: good.slice(0, 4), why: REQUIRED },
      { argv: [...good, "--key", READER_KEY], why: OPTION },
      { argv: [...good, READER_KEY], why: OPTION },
      { argv: [...good, "--restricted"], why: OPTION },
      { argv: argvFor("api.example.org"), why: ORIGIN },
      { argv: argvFor("https://api.example.org/nemar"), why: ORIGIN },
      { argv: argvFor(`https://${READER_KEY}@api.example.org`), why: ORIGIN },
      { argv: argvFor("http://api.example.org"), why: HTTPS },
      { argv: argvFor("ftp://127.0.0.1"), why: HTTPS },
      ...["0", "-1", "1e3", "soon", "86401"].flatMap((limit) =>
        ["--request-timeout", "--run-timeout"].map((name) => ({
          argv: [...good, `${name}=${limit}`],
          why: `${name} must be a number of seconds, more than 0 and at most 86400`,
        })),
      ),
      {
        argv: good,
        env: { NEMAR_CONFORMANCE_KEY: `${READER_KEY}\n` },
        why: "NEMAR_CONFORMANCE_KEY is not one word of printable characters",
      },
      {
        argv: good,
        env: { NEMAR_CONFORMANCE_OTHER_KEY: `Bearer ${STRANGER_KEY}` },
        why: "NEMAR_CONFORMANCE_OTHER_KEY is not one word of printable characters",
      },
    ];
    for (const { argv, env, why } of wrong) {
      const { code, lines } = await command(argv, env);
      expect(code, argv.join(" ")).toBe(2);
      expect(lines[0]).toBe(why);
      expect(lines[1]).toStartWith("usage: ");
      expect(lines).toHaveLength(2);
    }
    expect(log).toEqual([]);
  });
});

describe("the suite is copied into other repositories, so it stands alone", () => {
  const RUNNER = join(SUITE, "run.ts");
  const manifest = JSON.parse(readFileSync(join(SUITE, "manifest.json"), "utf8")) as {
    contract: string;
    contract_version: string;
    files: Record<string, string>;
  };

  test("manifest.json has the contract's version and the digest of every file", () => {
    expect(manifest.contract).toBe(BACKEND_CONTRACT_NAME);
    expect(manifest.contract_version).toBe(BACKEND_CONTRACT_VERSION);
    const files = readdirSync(SUITE).filter((name) => name !== "manifest.json");
    const digests = [...files, "../backend.ts"].map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(SUITE, name)))
        .digest("hex"),
    ]);
    expect(manifest.files).toEqual(Object.fromEntries(digests));
  });

  test.each([
    { platform: "a browser's or Bun's", lib: ["lib.es2022.d.ts", "lib.dom.d.ts"], types: [] },
    {
      platform: "the Workers runtime's",
      lib: ["lib.es2022.d.ts"],
      types: [join(import.meta.dir, "../backend/node_modules/@cloudflare/workers-types")],
    },
  ])(
    "run.ts imports the contract module alone and compiles under the strict flags with $platform types",
    ({ lib, types }) => {
      const { importedFiles } = ts.preProcessFile(readFileSync(RUNNER, "utf8"));
      expect(importedFiles.map(({ fileName }) => fileName)).toEqual(["../backend"]);
      const program = ts.createProgram([RUNNER], {
        noEmit: true,
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        lib: [...lib],
        types: [...types],
      });
      const errors = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      expect(errors).toEqual([]);
    },
    30_000,
  );
});
