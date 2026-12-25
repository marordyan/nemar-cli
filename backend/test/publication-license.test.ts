/**
 * The LICENSE the publication adds (ADR 0142, owner amendment of 2026-11-28).
 *
 * The License field in dataset_description.json is the dataset's license and a LICENSE file is
 * optional; when a dataset is published with none and its field names a license whose official
 * text NEMAR vendors, the `add_license` step writes LICENSE to `main` before the version tag.
 * Pinned here: the vendored texts are the ones `manifest.json` names; which fields get a file; the
 * file's bytes; that a depositor's license file is never replaced (by the tree check and by the
 * create-only write when a file appears between the read and the write); that an unknown license
 * gets nothing; and, through the real approve route, that the step runs before `create_tag`, writes
 * its audit row, and adds nothing once a tag was made.
 *
 * GitHub is a Bun.serve stand-in holding one fixture repository in memory (the dataset id below
 * is unallocated, and every host that is not loopback is refused and noted), so no real repository
 * or dataset is read or written.
 *
 * CI TIER: unit-pure. Hermetic: an in-process Worker over a local database and a local stand-in.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { PUBLICATION_STEPS } from "../../shared/publication-steps";
import {
  PUBLICATION_LICENSE_TEXTS,
  isRootLicenseFile,
  publicationLicenseFile,
  publicationLicenseHeader,
  publicationLicenseIdOf,
} from "../../shared/standard-edits/license";
import { adminRoutes } from "../src/routes/admin";
import { addPublicationLicense } from "../src/services/publication-license";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { seedScreenedRequest, seedUser } from "./helpers/publication-review";

const TEXTS_DIR = join(import.meta.dir, "..", "..", "scripts", "ci", "license-texts");
/** Unallocated, below the fixture band and far above every allocated id; never a real repository. */
const DATASET = "nm098773";
const PAT = "ghp_publication_license_test";
const ADMIN_KEY = "pub-license-admin-0123456789abcdef0123456789abcdef";

// ---------------------------------------------------------------------------------------------
// A GitHub stand-in: one repository, its main tree, blobs, and the Contents API's PUT
// ---------------------------------------------------------------------------------------------

interface Put {
  path: string;
  content: string;
  message: string;
  sha: string | undefined;
  branch: string;
}

interface GitHubStandIn {
  url: string;
  /** The files `main`'s tree lists. */
  files: Map<string, string>;
  /** Files the Contents API holds that the tree read did not list (a push between the two). */
  pushedLater: Map<string, string>;
  puts: Put[];
  /** Every request, method and path, in order. */
  log: string[];
  /** Mark the root listing truncated, as GitHub does for a root too large to list. */
  truncated: { root: boolean };
  /**
   * Failures to answer with, first match wins: `where` is `root` (the commit or tree read) or `put`;
   * `lose` commits the PUT and then answers 502, as a response lost on the way back.
   */
  failures: Array<{
    where: "root" | "blob" | "put";
    status: number;
    body?: string;
    lose?: boolean;
  }>;
  /** How many PUTs created or replaced a file (commits). */
  commits: { n: number };
  stop(): void;
}

function startGitHubStandIn(): GitHubStandIn {
  const files = new Map<string, string>();
  const pushedLater = new Map<string, string>();
  const puts: Put[] = [];
  const log: string[] = [];
  const truncated = { root: false };
  const failures: GitHubStandIn["failures"] = [];
  const commits = { n: 0 };
  const fail = (where: "root" | "blob" | "put") => {
    const f = failures.find((x) => x.where === where);
    return f && !f.lose
      ? new Response(f.body ?? "fail", { status: f.status, headers: { "Retry-After": "0" } })
      : null;
  };
  const shaOf = (path: string) => createHash("sha1").update(path).digest("hex");
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const prefix = `/repos/nemarDatasets/${DATASET}`;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      log.push(`${req.method} ${url.pathname}`);
      if (!url.pathname.startsWith(prefix)) return new Response("not found", { status: 404 });
      const rest = url.pathname.slice(prefix.length);
      if (req.method === "GET" && (rest === "/commits/main" || rest.startsWith("/git/trees/"))) {
        const failed = fail("root");
        if (failed) return failed;
      }
      if (req.method === "GET" && rest === "/commits/main") {
        return Response.json({ sha: "c".repeat(40), commit: { tree: { sha: "t".repeat(40) } } });
      }
      if (req.method === "GET" && rest.startsWith("/git/trees/")) {
        return Response.json({
          tree: [...files.keys()].map((path) => ({
            path,
            mode: "100644",
            type: "blob",
            sha: shaOf(path),
          })),
          truncated: truncated.root,
        });
      }
      if (req.method === "GET" && rest.startsWith("/git/blobs/")) {
        const failed = fail("blob");
        if (failed) return failed;
        const sha = rest.slice("/git/blobs/".length);
        const path = [...files.keys()].find((p) => shaOf(p) === sha);
        if (path === undefined) return new Response("not found", { status: 404 });
        return Response.json({ content: b64(files.get(path) as string), encoding: "base64" });
      }
      if (rest.startsWith("/contents/")) {
        const path = decodeURIComponent(rest.slice("/contents/".length));
        const held = files.get(path) ?? pushedLater.get(path);
        if (req.method === "GET") {
          return held === undefined
            ? new Response("not found", { status: 404 })
            : Response.json({ sha: shaOf(path) });
        }
        if (req.method === "PUT") {
          const failed = fail("put");
          if (failed) return failed;
          const body = (await req.json()) as {
            content: string;
            message: string;
            sha?: string;
            branch: string;
          };
          const content = Buffer.from(body.content, "base64").toString("utf8");
          puts.push({ path, content, message: body.message, sha: body.sha, branch: body.branch });
          // GitHub's own rule: a file that exists is replaced only with its sha.
          if (held !== undefined && body.sha === undefined) {
            return Response.json(
              { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' },
              { status: 422 },
            );
          }
          files.set(path, content);
          pushedLater.delete(path);
          commits.n++;
          if (failures.some((f) => f.where === "put" && f.lose)) {
            return new Response("bad gateway", { status: 502 });
          }
          return Response.json({ content: { path } }, { status: held === undefined ? 201 : 200 });
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    files,
    pushedLater,
    puts,
    log,
    truncated,
    failures,
    commits,
    stop: () => server.stop(true),
  };
}

/** Loopback goes through; any other host is refused and noted, so nothing real is reached. */
function refuseOutsideTraffic(): { refused: string[]; restore: () => void } {
  const realFetch = globalThis.fetch;
  const refused: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const host = new URL(req.url).hostname;
    if (host === "127.0.0.1" || host === "localhost") return realFetch(input as RequestInfo, init);
    refused.push(host);
    return Promise.reject(new Error(`this test file does not reach ${host}`));
  }) as typeof fetch;
  return {
    refused,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

const description = (license: string | undefined) =>
  JSON.stringify({
    Name: "A fixture",
    BIDSVersion: "1.9.0",
    Authors: ["A. Fixture"],
    License: license,
  });

let github: GitHubStandIn;
let outbound: ReturnType<typeof refuseOutsideTraffic>;

beforeAll(() => {
  github = startGitHubStandIn();
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = github.url;
  outbound = refuseOutsideTraffic();
});

afterAll(() => {
  outbound.restore();
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop();
});

beforeEach(() => {
  github.files.clear();
  github.pushedLater.clear();
  github.puts.length = 0;
  github.log.length = 0;
  github.truncated.root = false;
  github.failures.length = 0;
  github.commits.n = 0;
});

afterEach(() => {
  expect(outbound.refused).toEqual([]);
});

// ---------------------------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------------------------

describe("the official texts and the file", () => {
  test("every vendored text is byte for byte the file manifest.json names, by its SHA-256", () => {
    const manifest = JSON.parse(readFileSync(join(TEXTS_DIR, "manifest.json"), "utf8")) as {
      texts: Record<string, { file: string; sha256: string }>;
    };
    expect(Object.keys(PUBLICATION_LICENSE_TEXTS).sort()).toEqual(
      Object.keys(manifest.texts).sort(),
    );
    for (const [spdx, entry] of Object.entries(manifest.texts)) {
      const imported = PUBLICATION_LICENSE_TEXTS[spdx] as string;
      expect(createHash("sha256").update(imported, "utf8").digest("hex")).toBe(entry.sha256);
      expect(imported).toBe(readFileSync(join(TEXTS_DIR, entry.file), "utf8"));
    }
  });

  test("the file is the header line, a blank line and the official text", () => {
    const file = publicationLicenseFile("CC-BY-4.0") as string;
    expect(file.split("\n")[0]).toBe(
      "License: CC-BY-4.0, as declared in dataset_description.json; text added by NEMAR at publication.",
    );
    expect(file).toBe(
      `${publicationLicenseHeader("CC-BY-4.0")}\n\n${PUBLICATION_LICENSE_TEXTS["CC-BY-4.0"]}`,
    );
    expect(publicationLicenseFile("MIT")).toBeNull();
  });

  test("a field names a file only when it names one vendored license and version exactly", () => {
    const cases: Array<[unknown, string | null]> = [
      ["CC-BY-4.0", "CC-BY-4.0"],
      ["cc by 4.0", "CC-BY-4.0"],
      ["CC BY-NC-SA 4.0 International", "CC-BY-NC-SA-4.0"],
      ["https://creativecommons.org/licenses/by-nd/4.0/legalcode", "CC-BY-ND-4.0"],
      ["CC0", "CC0-1.0"],
      ["CC0-1.0", "CC0-1.0"],
      ["https://creativecommons.org/publicdomain/zero/1.0/", "CC0-1.0"],
      // A bare family is not a version, and other versions have no vendored text.
      ["CC-BY", null],
      ["CC-BY-3.0", null],
      // No Open Data Commons text is vendored; other licenses get nothing.
      ["PDDL-1.0", null],
      ["ODbL-1.0", null],
      ["MIT", null],
      // A field that says more than one license, or more than the license, is not one.
      ["CC-BY-4.0 AND MIT", null],
      ["CC-BY-4.0, no commercial use", null],
      ["", null],
      [undefined, null],
      [42, null],
    ];
    for (const [field, spdx] of cases)
      expect([field, publicationLicenseIdOf(field)]).toEqual([field, spdx]);
  });

  test("a root license file of any spelling counts as the depositor's", () => {
    for (const p of [
      "LICENSE",
      "license",
      "license.md",
      "LICENSE.txt",
      "LICENCE.md",
      "LICENSE-CC0.txt",
      "LICENSE_data",
      "Licence_agreement.pdf",
      "COPYING",
      "COPYING.LESSER",
    ]) {
      expect([p, isRootLicenseFile(p)]).toEqual([p, true]);
    }
    for (const p of ["README", "LICENSES", "licensed.txt", "my-license.txt", "sub/LICENSE"]) {
      expect([p, isRootLicenseFile(p)]).toEqual([p, false]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The write, against the stand-in
// ---------------------------------------------------------------------------------------------

describe("addPublicationLicense", () => {
  test("adds LICENSE with the official text when there is none", async () => {
    github.files.set("dataset_description.json", description("CC BY 4.0"));
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "added",
      spdx: "CC-BY-4.0",
    });
    expect(github.puts).toHaveLength(1);
    const put = github.puts[0] as Put;
    expect(put).toMatchObject({ path: "LICENSE", branch: "main", sha: undefined });
    expect(put.content).toBe(publicationLicenseFile("CC-BY-4.0") as string);
    expect(put.message).toBe("Add LICENSE (CC-BY-4.0) as declared in dataset_description.json");
  });

  test("never replaces a LICENSE the depositor wrote, in any spelling", async () => {
    for (const name of [
      "LICENSE",
      "LICENSE.txt",
      "licence",
      "license.md",
      "LICENSE-CC0.txt",
      "LICENSE_data",
      "Licence_agreement.pdf",
      "COPYING.LESSER",
    ]) {
      github.files.clear();
      github.files.set("dataset_description.json", description("CC0"));
      github.files.set(name, "My own words.\n");
      expect(await addPublicationLicense(DATASET, PAT)).toEqual({ outcome: "present", path: name });
      expect(github.files.get(name)).toBe("My own words.\n");
    }
    expect(github.puts).toEqual([]);
  });

  test("a LICENSE pushed between the read and the write is kept: the write is create-only", async () => {
    github.files.set("dataset_description.json", description("CC0"));
    github.pushedLater.set("LICENSE", "Pushed a moment ago.\n");
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "present",
      path: "LICENSE",
    });
    // The one PUT carried no sha, and GitHub refused it, so nothing was replaced.
    expect(github.puts.map((p) => p.sha)).toEqual([undefined]);
    expect(github.pushedLater.get("LICENSE")).toBe("Pushed a moment ago.\n");
    expect(github.files.has("LICENSE")).toBe(false);
  });

  test("a license NEMAR holds no text for gets nothing", async () => {
    for (const license of ["MIT", "PDDL-1.0", "CC-BY", "Ask the authors"]) {
      github.files.clear();
      github.files.set("dataset_description.json", description(license));
      expect(await addPublicationLicense(DATASET, PAT)).toEqual({ outcome: "no_text" });
    }
    expect(github.puts).toEqual([]);
  });

  test("no License field, or no readable description, gets nothing", async () => {
    github.files.set("dataset_description.json", description(undefined));
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "no_field",
      reason: "no_license",
    });
    github.files.set("dataset_description.json", "{ not json");
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "no_field",
      reason: "description_invalid",
    });
    github.files.clear();
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "no_field",
      reason: "description_missing",
    });
    expect(github.puts).toEqual([]);
  });
});

describe("addPublicationLicense: the root, a BOM, and GitHub's refusals", () => {
  test("a BOM-prefixed description parses", async () => {
    github.files.set("dataset_description.json", `\uFEFF${description("CC0")}`);
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "added",
      spdx: "CC0-1.0",
    });
  });

  test("the root is listed without recursion, and a truncated root listing writes nothing", async () => {
    github.files.set("dataset_description.json", description("CC0"));
    github.truncated.root = true;
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({ outcome: "root_unlisted" });
    expect(github.puts).toEqual([]);
    expect(github.log.some((l) => l.includes("recursive"))).toBe(false);
  });

  test("a 422 that is not the sha message throws, and nothing counts as written", async () => {
    github.files.set("dataset_description.json", description("CC0"));
    github.failures.push({ where: "put", status: 422, body: '{"message":"Invalid request."}' });
    await expect(addPublicationLicense(DATASET, PAT)).rejects.toThrow("GitHub API error 422");
    expect(github.commits.n).toBe(0);
  });

  test("a LICENSE byte for byte the generated one is an earlier write, not the depositor's", async () => {
    github.files.set("dataset_description.json", description("CC0"));
    github.files.set("LICENSE", publicationLicenseFile("CC0-1.0") as string);
    expect(await addPublicationLicense(DATASET, PAT)).toEqual({
      outcome: "added_earlier",
      spdx: "CC0-1.0",
    });
    expect(github.puts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// The step, through the approve route
// ---------------------------------------------------------------------------------------------

describe("dataset metadata steps of an approval", () => {
  let db: Database;
  let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

  beforeEach(async () => {
    db = freshDb();
    app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.route("/admin", adminRoutes);
    await seedUser(db, "pubLicenseAdmin", "admin", ADMIN_KEY);
  });

  /** A request resumed with every step before `upTo` done (the publication is underway). */
  function seedResumed(upTo: (typeof PUBLICATION_STEPS)[number]): number {
    const { requestId } = seedScreenedRequest(db, {
      datasetId: DATASET,
      requestStatus: "approving",
    });
    db.run("UPDATE datasets SET concept_doi = ? WHERE dataset_id = ?", [
      "10.82901/nemar.test",
      DATASET,
    ]);
    const done = PUBLICATION_STEPS.slice(0, PUBLICATION_STEPS.indexOf(upTo));
    db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
      JSON.stringify(done),
      requestId,
    ]);
    return requestId;
  }

  const approve = () =>
    app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ resume: true }),
      },
      { DB: realD1(db), ENVIRONMENT: "production", GITHUB_ADMIN_PAT: PAT } as Bindings,
    );

  const stepsOf = (id: number) =>
    JSON.parse(
      (
        db.query("SELECT steps_completed FROM publication_requests WHERE id = ?").get(id) as {
          steps_completed: string;
        }
      ).steps_completed,
    ) as string[];

  test("publishes the DOI with a checkable commit on main", async () => {
    github.files.set("dataset_description.json", description(undefined));
    const id = seedResumed("update_metadata");
    await approve();

    expect(stepsOf(id)).toContain("update_metadata");
    expect(github.puts.find(({ path }) => path === "dataset_description.json")).toMatchObject({
      message: "Update DatasetDOI with concept DOI: 10.82901/nemar.test",
      branch: "main",
    });
  });

  test("resuming after the DOI commit preserves existing JSON and writes nothing to it", async () => {
    const current = '{"Name":"A fixture","DatasetDOI":"10.82901/nemar.test","Version":"1.0.0"}\n';
    github.files.set("dataset_description.json", current);
    const id = seedResumed("update_metadata");
    await approve();

    expect(stepsOf(id)).toContain("update_metadata");
    expect(github.puts.filter(({ path }) => path === "dataset_description.json")).toEqual([]);
    expect(github.files.get("dataset_description.json")).toBe(current);
  });

  test("adds LICENSE before the tag, and records it", async () => {
    github.files.set("dataset_description.json", description("CC-BY-NC-4.0"));
    const id = seedResumed("add_license");
    // The stand-in implements no tag API, so the run stops at create_tag, after this step.
    await approve();
    expect(stepsOf(id)).toContain("add_license");
    expect(github.files.get("LICENSE")).toBe(publicationLicenseFile("CC-BY-NC-4.0") as string);
    const firstPut = github.log.findIndex(
      (l) => l === `PUT /repos/nemarDatasets/${DATASET}/contents/LICENSE`,
    );
    const firstTag = github.log.findIndex(
      (l) => l.includes("/git/refs") || l.includes("/git/tags"),
    );
    expect(firstPut).toBeGreaterThanOrEqual(0);
    if (firstTag >= 0) expect(firstPut).toBeLessThan(firstTag);
    const audit = db
      .query(
        "SELECT resource_id, details FROM audit_log WHERE action = 'publication_license_added'",
      )
      .all() as Array<{ resource_id: string; details: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]?.resource_id).toBe(DATASET);
    expect(JSON.parse(audit[0]?.details as string)).toEqual({
      request_id: id,
      outcome: "added",
      spdx: "CC-BY-NC-4.0",
    });
  });

  test("keeps the depositor's LICENSE and writes no audit row", async () => {
    github.files.set("dataset_description.json", description("CC-BY-NC-4.0"));
    github.files.set("LICENSE", "The depositor's own.\n");
    const id = seedResumed("add_license");
    await approve();
    expect(stepsOf(id)).toContain("add_license");
    expect(github.files.get("LICENSE")).toBe("The depositor's own.\n");
    expect(github.puts).toEqual([]);
    expect(
      db
        .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'publication_license_added'")
        .get(),
    ).toEqual({ n: 0 });
  });

  const auditRows = (action: string) =>
    db.query("SELECT details FROM audit_log WHERE action = ?").all(action) as Array<{
      details: string;
    }>;

  for (const [label, where, status, body] of [
    ["a 5xx on the root read", "root", 503, "unavailable"],
    ["a 403 on the root read", "root", 403, '{"message":"Resource not accessible by integration"}'],
    ["a 429 on the root read", "root", 429, "slow down"],
    ["a 5xx on the PUT", "put", 502, "bad gateway"],
    ["a 403 on the PUT", "put", 403, '{"message":"Resource not accessible by integration"}'],
    ["a 429 on the PUT", "put", 429, "slow down"],
  ] as const) {
    test(`${label} fails the step; a retry adds exactly one commit`, async () => {
      github.files.set("dataset_description.json", description("CC-BY-4.0"));
      const id = seedResumed("add_license");
      github.failures.push({ where, status, body });
      const failed = await approve();
      expect(failed.status).toBe(500);
      expect(((await failed.json()) as { step: string }).step).toBe("add_license");
      expect(stepsOf(id)).not.toContain("add_license");
      expect(github.files.has("LICENSE")).toBe(false);
      github.failures.length = 0;
      await approve();
      expect(stepsOf(id)).toContain("add_license");
      expect(github.commits.n).toBe(1);
      expect(github.files.get("LICENSE")).toBe(publicationLicenseFile("CC-BY-4.0") as string);
      expect(auditRows("publication_license_added")).toHaveLength(1);
    });
  }

  test("a PUT whose answer was lost: the retry finds the file and writes the audit row it missed", async () => {
    github.files.set("dataset_description.json", description("CC-BY-4.0"));
    const id = seedResumed("add_license");
    github.failures.push({ where: "put", status: 502, lose: true });
    expect((await approve()).status).toBe(500);
    expect(stepsOf(id)).not.toContain("add_license");
    expect(github.commits.n).toBe(1);
    expect(auditRows("publication_license_added")).toHaveLength(0);
    github.failures.length = 0;
    await approve();
    expect(stepsOf(id)).toContain("add_license");
    // No second write, and the row is written once.
    expect(github.commits.n).toBe(1);
    const rows = auditRows("publication_license_added");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.details as string)).toEqual({
      request_id: id,
      outcome: "added_earlier",
      spdx: "CC-BY-4.0",
    });
  });

  for (const [label, setup] of [
    [
      "an unreadable description (5xx)",
      () => {
        github.files.set("dataset_description.json", description("CC0"));
        github.failures.push({ where: "blob", status: 503, body: "unavailable" });
      },
    ],
    ["an invalid description", () => github.files.set("dataset_description.json", "{ not json")],
  ] as const) {
    test(`an existing LICENSE beside ${label} completes as present, with no skipped row`, async () => {
      setup();
      github.files.set("LICENSE", "The depositor's own.\n");
      const id = seedResumed("add_license");
      await approve();
      expect(stepsOf(id)).toContain("add_license");
      expect(github.puts).toEqual([]);
      expect(github.files.get("LICENSE")).toBe("The depositor's own.\n");
      expect(auditRows("publication_license_skipped")).toHaveLength(0);
      expect(auditRows("publication_license_added")).toHaveLength(0);
    });
  }

  test("a repeated no_field writes one row", async () => {
    github.files.set("dataset_description.json", "{ not json");
    const first = seedResumed("add_license");
    await approve();
    expect(stepsOf(first)).toContain("add_license");
    db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
      JSON.stringify(PUBLICATION_STEPS.slice(0, PUBLICATION_STEPS.indexOf("add_license"))),
      first,
    ]);
    await approve();
    expect(auditRows("publication_license_skipped")).toHaveLength(1);
  });

  test("an invalid description is logged and recorded as no_field", async () => {
    github.files.set("dataset_description.json", "{ not json");
    const id = seedResumed("add_license");
    await approve();
    expect(stepsOf(id)).toContain("add_license");
    expect(github.puts).toEqual([]);
    const rows = auditRows("publication_license_skipped");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.details as string)).toEqual({
      request_id: id,
      outcome: "no_field",
      reason: "description_invalid",
    });
  });

  test("a run resumed after its tag was made adds nothing", async () => {
    github.files.set("dataset_description.json", description("CC0"));
    const id = seedResumed("add_license");
    db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
      JSON.stringify([...stepsOf(id), "create_tag"]),
      id,
    ]);
    await approve();
    expect(stepsOf(id)).toContain("add_license");
    expect(github.puts.filter((p) => p.path === "LICENSE")).toEqual([]);
  });
});
