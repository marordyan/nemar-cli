/**
 * nemar-api passes the backend conformance suite (ADR 0197): the whole suite, in process, through
 * `worker.fetch`, so the host fork, the routes and the global middleware are the production ones, over
 * a database with every migration. A loopback stand-in for S3 holds a real dataset's manifest, and
 * answers as the raw content host for the first file of it that git tracks, whose bytes are the ones its
 * blob id names. Nothing of nemar-api is replaced. The suite's own cases, each made to fail, are
 * `test/backend-conformance.unit.test.ts`.
 *
 * The run is the command's own (`scripts/backend-conformance.ts`), with what it sends handed to the
 * Worker. Anyone may read the published dataset, so the errors cases ask about a pre-published one, with
 * its owner's key and a stranger's. The data plane serves published datasets only, to its owner as to
 * anyone, so the cases that need that one's manifest are skipped: a refusal of everybody shows nothing.
 *
 * CI TIER: unit-pure. Offline: a local `Bun.serve` stand-in, no real S3 and no GitHub.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../scripts/backend-conformance";
import worker from "../src/index";
import { ABSENT_DATASET_ID } from "../src/services/datasetId";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import type { Bindings } from "../src/types/bindings";
import {
  BYPASS,
  ISSUER,
  MEMBER_KEY,
  OWNER_KEY,
  type OidcHarness,
  startOidcHarness,
} from "./helpers/oidc-harness";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const PUBLISHED = "nm000132";
const PRE_PUBLISHED = "nm000200";
const NO_VERSION = "nm000201";
const MANIFEST = readFileSync(
  join(import.meta.dir, "fixtures/manifest-nm000132-v1.1.1.json"),
  "utf8",
);

/** The first file git tracks in that manifest, and the bytes of the blob it names. */
const TRACKED = { path: ".bidsignore", bytes: ".nemar/\n" };

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let h: OidcHarness;
let s3: S3ManifestStandin;

beforeAll(() => {
  s3 = startS3ManifestStandin();
  s3.put(`/${PUBLISHED}/version/v1.1.1.json`, MANIFEST);
  s3.put(`/nemarDatasets/${PUBLISHED}/v1.1.1/${TRACKED.path}`, TRACKED.bytes);
});
afterAll(() => s3.stop());

function seed(id: string, visibility: "public" | "private", version?: string): void {
  h.db
    .prepare(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
       VALUES (?, ?, ?, 'active', ?, 0)`,
    )
    .run(id, `Dataset ${id}`, h.ids.owner, visibility);
  if (version === undefined) return;
  h.db
    .prepare(
      "INSERT INTO dataset_versions (dataset_id, version, doi, provider) VALUES (?, ?, ?, 'ezid')",
    )
    .run(id, version, `10.5072/FK2${id}`);
}

beforeEach(async () => {
  resetManifestAnswerMemo();
  h = await startOidcHarness({
    DATA_BASE_URL: "https://data.nemar.org",
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
    GITHUB_RAW_BASE: s3.url,
    GITHUB_ADMIN_PAT: "test-pat",
  } as Partial<Bindings>);
  seed(PUBLISHED, "public", "1.1.1");
  seed(PRE_PUBLISHED, "private", "1.0.0");
  seed(NO_VERSION, "private");
});

interface Sent {
  origin: string;
  authorization: string | null;
}

/** One run of the command against the Worker: what it printed, and where each request went. */
async function conform(
  options: readonly string[],
  env: Record<string, string>,
): Promise<{ code: number; said: Record<string, string>; lines: string[]; sent: Sent[] }> {
  const sent: Sent[] = [];
  const lines: string[] = [];
  const code = await main(
    ["--base", ISSUER, "--dataset", PUBLISHED, "--unknown", ABSENT_DATASET_ID, ...options],
    env,
    (line) => lines.push(line),
    async (request) => {
      sent.push({
        origin: new URL(request.url).origin,
        authorization: request.headers.get("Authorization"),
      });
      const headers = new Headers(request.headers);
      // The rate limiter's documented bypass: bun has no Cache API for it to count in.
      headers.set("X-Test-Bypass", BYPASS);
      return worker.fetch(new Request(request, { headers }), h.env, ctx);
    },
  );
  for (const line of lines) {
    for (const key of [OWNER_KEY, MEMBER_KEY]) expect(line).not.toContain(key);
    expect(line).not.toMatch(/https?:|\?/);
  }
  const results = lines.flatMap((line) => {
    const [, outcome, id, detail] =
      /^(pass|fail|skipped) +([a-z]+\.[a-z-]+) +(.*)$/.exec(line) ?? [];
    return id === undefined ? [] : [[id, `${outcome}: ${detail}`]];
  });
  return { code, said: Object.fromEntries(results), lines, sent };
}

const BOTH = { NEMAR_CONFORMANCE_KEY: OWNER_KEY, NEMAR_CONFORMANCE_OTHER_KEY: MEMBER_KEY };
const REFUSED = "to its reader too, so another's refusal shows nothing";

describe("nemar-api passes the suite of the contract it declares", () => {
  test("one run passes every case or says why it shows nothing, and exits 0", async () => {
    const { code, said, lines } = await conform(["--restricted", PRE_PUBLISHED], BOTH);
    expect(said).toEqual({
      "descriptor.answers": "pass: 200",
      "descriptor.parses": "pass: a client reads it",
      "descriptor.version": "pass: 1.0.0",
      "descriptor.words": "pass: every key and word is the contract's",
      "descriptor.capabilities": "pass: 2 declared, each with cases",
      "descriptor.paths": "pass: no absolute address",
      "descriptor.headers": "pass: Cache-Control, X-Nemar-Api-Version",
      "descriptor.head": "pass: 200",
      "descriptor.open": "pass: the same bytes with a credential",
      "descriptor.openapi": "pass: 200",
      "catalog.ids": "pass: datasets.ids matches each",
      // The owner's key: the pre-published datasets are in the list too.
      "catalog.list": "pass: 200, 3 entries",
      "catalog.paging": "pass: 1 entries, then 1 others",
      "catalog.item": "pass: 200",
      "catalog.unknown": "pass: 404",
      "manifest.entries": `pass: 200, ${Object.keys(JSON.parse(MANIFEST).files).length} entries`,
      "manifest.git-tracked": "pass: 200",
      "manifest.git-tracked-read": "pass: 200, as many bytes as size",
      "manifest.annexed": "pass: 200",
      "errors.list": "pass: not in the list of another account, not in the list of no credential",
      "errors.item": "pass: 404 to another account, 404 to no credential",
      "errors.manifest": `skipped: 404 at manifest ${REFUSED}`,
      "errors.git-tracked": `skipped: 404 at manifest of restricted ${REFUSED}`,
      "errors.annexed": `skipped: 404 at manifest of restricted ${REFUSED}`,
    });
    expect(lines.slice(-3)).toEqual([
      "access control was tested in part: 3 of 5 errors cases were skipped",
      expect.stringMatching(/^the other key was not checked, and a mistyped one can pass/),
      "21 passed, 0 failed, 3 skipped",
    ]);
    expect(code).toBe(0);
  });

  test("a pre-published dataset with no version has no manifest to refuse, and the rest holds", async () => {
    const { code, said } = await conform(["--restricted", NO_VERSION], BOTH);
    expect(said["errors.item"]).toBe("pass: 404 to another account, 404 to no credential");
    for (const id of ["errors.manifest", "errors.git-tracked", "errors.annexed"]) {
      expect(said[id]).toBe("skipped: restricted has no current state, so no manifest to refuse");
    }
    expect(code).toBe(0);
  });

  test("a reader with no key: nothing fails, and access control is said to be untested", async () => {
    const { code, said, lines } = await conform([], {});
    // One dataset is public here, and the page after it is empty, as an offset past the end is.
    expect(said["catalog.paging"]).toBe("pass: 1 entries, then 0 others");
    const notPassed = Object.keys(said).filter((id) => !said[id]?.startsWith("pass"));
    expect(notPassed).toEqual([
      "descriptor.open",
      "errors.list",
      "errors.item",
      "errors.manifest",
      "errors.git-tracked",
      "errors.annexed",
    ]);
    expect(notPassed.filter((id) => !said[id]?.startsWith("skipped"))).toEqual([]);
    expect(lines.at(-2)).toStartWith("access control was NOT tested");
    expect(code).toBe(0);
  });

  test("a published dataset is no restricted one: the errors cases say who may read it", async () => {
    const { code, said } = await conform([], BOTH);
    expect(said["errors.list"]).toBe("fail: catalog_list with another account names restricted");
    expect(said["errors.item"]).toBe(
      "fail: 200 at GET catalog_item with another account, which is no refusal",
    );
    expect(code).toBe(1);
  });

  test("the keys go to the API's origin alone, though every file's address is the data host's", async () => {
    const { sent } = await conform(["--restricted", PRE_PUBLISHED], BOTH);
    const sentTo = (origin: string) =>
      new Set(
        sent.filter((one) => one.origin === origin).map(({ authorization }) => authorization),
      );
    expect(new Set(sent.map(({ origin }) => origin))).toEqual(
      new Set([ISSUER, "https://data.nemar.org"]),
    );
    expect(sentTo("https://data.nemar.org")).toEqual(new Set([null]));
    // It serves no git, so no key is sent as git sends it.
    expect(sentTo(ISSUER)).toEqual(new Set([null, `Bearer ${OWNER_KEY}`, `Bearer ${MEMBER_KEY}`]));
  });
});
