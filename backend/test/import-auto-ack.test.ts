import { recordingBinding } from "./helpers/cloudflare-email";
/**
 * The server acknowledges an OpenNeuro mirror's unread formats and image or document files, and
 * every held mirror carries one cause (ADR 0157, epic #2713, #2715).
 *
 * Real engine only: bun:sqlite behind realD1 with every migration applied, and the real entry
 * points (`releaseHeldImport`, `sweepHeldImports`, `releaseBidsBlockedMirrors`, `notifyAdminsOfScreen`,
 * the batch route and `GET /admin/imports/held` through Hono's `app.request()`). GitHub is a
 * `Bun.serve()` stand-in (NEMAR_GITHUB_API_URL) that answers `main`'s head, the screened commit's
 * recursive tree, a ref's commit, the repository files, the BIDS validation runs, and records every
 * `repository_dispatch`. The license registries are the RECORDED responses of
 * `test/fixtures/license-lineage/` (OpenNeuro's ds003645 v2.0.2, CC0). The administrators' mail is
 * answered as accepted and its bodies kept. Any other host is refused and fails the test.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import { Hono } from "hono";
import { keySetDigestWeb } from "../../shared/content-recovery-report";
import type { HeldImportsResponse } from "../../shared/contract/publish-metrics";
import {
  type FormatReader,
  type ReaderLimits,
  bufferSource,
  cachedSource,
  limitsFor,
} from "../../shared/identifier-readers";
import {
  type DatasetRecord,
  type ScreenReport,
  parseScreenReport,
} from "../../shared/identifier-screen-report";
import { BRAINVISION_READER } from "../../shared/readers/brainvision";
import { FIF_READER } from "../../shared/readers/fif";
import { MEF3_READER } from "../../shared/readers/mef3";
import { NIFTI_READER } from "../../shared/readers/nifti";
import { NIRX_READER } from "../../shared/readers/nirx";
import { SNIRF_READER } from "../../shared/readers/snirf";
import { TEXT_HEADER_MAX_BYTES } from "../../shared/readers/text-header";
import {
  type StandIn,
  standInUrlFor,
  startStandIn,
} from "../../test/fixtures/license-lineage/stand-in";
import { adminRoutes } from "../src/routes/admin";
import webhooks from "../src/routes/webhooks";
import { signIdentifierScreenCallbackToken } from "../src/services/github";
import {
  MIRROR_AUTO_ACK_LINE,
  RESET_SCREEN_COLUMNS_SQL,
  notifyAdminsOfScreen,
  screenEmailSection,
} from "../src/services/identifier-screen";
import {
  causeOfRefusal,
  evaluateMirrorAck,
  mirrorMayAutoPublish,
  recordMirrorAcknowledgment,
} from "../src/services/import-auto-ack";
import { DATA_UNVERIFIED_NOTE, runImportRecovery } from "../src/services/import-recovery";
import {
  IMPORTER_HOLD_PREFIX,
  RESCREEN_FAILED_AUDIT_ACTION,
  RESCREEN_MAX_FAILED_STARTS,
  releaseBidsBlockedMirrors,
  releaseHeldImport,
  sweepHeldImports,
} from "../src/services/import-release";
import { FAST_FIRST_RETRY_DELAY_MS, FAST_FIRST_RETRY_QUERY } from "../src/services/import-retry";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
const ADMIN_KEY = "import-auto-ack-admin-key-0123456789abcdef0123456789";
/** A mirror of ds003645, whose v2.0.2 snapshot the registries' recordings hold (CC0). */
const MIRROR = "on003645";
const UPSTREAM = "10.18112/openneuro.ds003645.v2.0.2";
const NEWER_UPSTREAM = "10.18112/openneuro.ds003645.v2.1.0";
const POLICY =
  "https://docs.nemar.org/platform/identifier-screening/#public-upstream-acknowledgment";
const DESCRIPTION_NO_SOURCE = JSON.stringify({ Name: "x", License: "CC0" });
const DESCRIPTION_WITH_SOURCE = JSON.stringify({
  Name: "x",
  License: "CC0",
  SourceDatasets: [{ DOI: `doi:${UPSTREAM}`, Version: "2.0.2" }],
});
const PLAIN_TREE = ["dataset_description.json", "sub-01/eeg/sub-01_task-x_eeg.set"];

interface Dispatch {
  event_type: string;
  client_payload: Record<string, unknown>;
}

let dispatches: Dispatch[] = [];
/** The status the stand-in answers a screen dispatch with: 204, or a failure. */
let screenDispatchStatus = 204;
const heads = new Map<string, string>();
const trees = new Map<string, string[] | "fail" | "truncated">();
const files = new Map<string, Record<string, string>>();
/** The commit a ref (a version tag) names; the screened head unless a test says otherwise. */
const refCommits = new Map<string, string>();
let runs: Record<string, "success" | "failure" | "running"> = {};

const github: Server = Bun.serve({
  port: 0,
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (req.method === "POST" && p === "/repos/nemarDatasets/.github/dispatches") {
      const d = (await req.json()) as Dispatch;
      if (d.event_type === "run-identifier-screen" && screenDispatchStatus !== 204) {
        return Response.json({ message: "x" }, { status: screenDispatchStatus });
      }
      dispatches.push(d);
      return new Response(null, { status: 204 });
    }
    const ref = /^\/repos\/nemarDatasets\/([^/]+)\/git\/ref\/heads\/main$/.exec(p);
    if (ref) {
      return Response.json({
        object: { sha: heads.get(ref[1] as string) ?? HEAD, type: "commit" },
      });
    }
    const commit = /^\/repos\/nemarDatasets\/([^/]+)\/commits\/([^/]+)$/.exec(p);
    if (commit) {
      const answer = refCommits.get(decodeURIComponent(commit[2] as string)) ?? HEAD;
      // A status instead of a commit: GitHub's answer for a tag that is not there, or a failure.
      if (/^\d{3}$/.test(answer))
        return Response.json({ message: "x" }, { status: Number(answer) });
      return new Response(answer);
    }
    const tree = /^\/repos\/nemarDatasets\/([^/]+)\/git\/trees\/([0-9a-f]{40})$/.exec(p);
    if (tree) {
      const t = trees.get(tree[1] as string) ?? PLAIN_TREE;
      if (t === "fail") return Response.json({ message: "Server Error" }, { status: 500 });
      return Response.json({
        sha: tree[2],
        tree: (t === "truncated" ? PLAIN_TREE : t).map((path) => ({ path, type: "blob" })),
        truncated: t === "truncated",
      });
    }
    const runsOf =
      /^\/repos\/nemarDatasets\/([^/]+)\/actions\/workflows\/bids-validation\.yml\/runs$/.exec(p);
    if (runsOf) {
      const state = runs[runsOf[1] as string] ?? "running";
      return Response.json({
        workflow_runs: [
          {
            status: state === "running" ? "in_progress" : "completed",
            conclusion: state === "running" ? null : state,
            html_url: "x",
          },
        ],
      });
    }
    const content = /^\/repos\/nemarDatasets\/([^/]+)\/contents\/(.+)$/.exec(p);
    const text = content
      ? files.get(content[1] as string)?.[decodeURIComponent(content[2] as string)]
      : undefined;
    if (text === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
  },
});

let registries: StandIn;
const refused: string[] = [];
const realFetch = globalThis.fetch;
let mail = recordingBinding();

beforeAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const target = standInUrlFor(url, registries.bases);
    if (target !== null) return realFetch(new Request(target, req));
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return realFetch(req);
    refused.push(url.hostname);
    throw new Error(`this test file does not reach ${url.hostname}`);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop(true);
});

let db: Database;
let d1: D1Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let importerId: number;
let otherAdminId: number;

beforeEach(async () => {
  registries = startStandIn();
  refused.length = 0;
  dispatches = [];
  screenDispatchStatus = 204;
  mail = recordingBinding();
  heads.clear();
  trees.clear();
  files.clear();
  refCommits.clear();
  runs = {};
  db = freshDb();
  d1 = realD1(db);
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  app.route("/webhooks", webhooks);
  importerId = seedUser("nemaradmin", "admin");
  otherAdminId = seedUser("reviewer", "admin");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    importerId,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
});

afterEach(() => {
  registries.stop();
  expect(refused).toEqual([]);
  expect(registries.misses).toEqual([]);
});

function env(production = true, overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: d1,
    ENVIRONMENT: production ? "production" : "test",
    GITHUB_ADMIN_PAT: "ghp_import_auto_ack_test",
    PRESCREEN_CALLBACK_SECRET: "import-auto-ack-secret",
    API_BASE_URL: "https://api.test.nemar.org",
    EMAIL: mail.binding,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    ...overrides,
  } as Bindings;
}

function seedUser(username: string, role: string): number {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES (?, ?, 'x', 'approved', ?, 1)`,
    [username, `${username}@example.org`, role],
  );
  return db.query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?").get(username)
    ?.id as number;
}

/** A version-2 report the production parser accepts, with the screen's BIDS photograph count. */
function report(
  datasetId: string,
  status: string,
  o: {
    kinds?: Record<string, number>;
    formats?: Record<string, number>;
    /** BIDS photographs over tree and history; `null` for a screen that did not count them. */
    photos?: number | null;
    edf?: number;
    fifShortKeys?: DatasetRecord["fif_short_keys"];
    /** A partial read: its reasons, and the reader tallies that show it. */
    partial?: {
      reasons: string[];
      byFormat: Record<string, { files: number; read: number; partial: number; failed: number }>;
    };
  } = {},
): ScreenReport {
  const edf = o.edf ?? 0;
  return parseScreenReport({
    version: 2,
    scanner: "identifier-scan@abcdef1",
    head: HEAD,
    scan: {
      id: datasetId,
      version: null,
      scanned_at: "2026-12-03T12:00:00.000Z",
      manifest_source: "clone",
      status,
      incomplete: o.partial !== undefined,
      incomplete_reasons: o.partial?.reasons ?? [],
      files: {
        total: 20,
        edf_bdf: edf,
        header_read: o.partial?.byFormat.edf?.read ?? edf,
        header_read_failed: o.partial?.byFormat.edf?.failed ?? 0,
      },
      ...(o.kinds ? { findings_by_kind: o.kinds } : {}),
      unscreened_formats: o.formats ?? { ".set": 2 },
      read_by_format:
        o.partial?.byFormat ??
        (edf > 0 ? { edf: { files: edf, read: edf, partial: 0, failed: 0 } } : {}),
      companion_missing: 0,
      readers: {},
      ...(o.photos === null ? {} : { bids_photo_files: o.photos ?? 0 }),
      ...(o.fifShortKeys ? { fif_short_keys: o.fifShortKeys } : {}),
    },
  });
}

interface Seed {
  dataset?: string;
  status?: string;
  blockReason?: string | null;
  screen?: ScreenReport | null;
  description?: string;
  versionTag?: string | null;
  source?: string;
}

/** A mirror import as finalize leaves it: complete, its data check of the screened commit, a request. */
function seed(s: Seed = {}): number {
  const id = s.dataset ?? MIRROR;
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox,
                           github_repo, source, source_id)
     VALUES (?, 'A mirrored dataset', ?, 'active', 'private', 0, ?, ?, ?)`,
    [id, importerId, `nemarDatasets/${id}`, s.source ?? "openneuro", `ds${id.slice(2)}`],
  );
  db.run(
    `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, attempt_started_at,
                              data_verified_at, data_verified_commit, data_verified_keys)
     VALUES (?, 'openneuro', ?, 'finalize', 'complete', datetime('now', '-1 hour'), datetime('now'), ?, 3)`,
    [id, `ds${id.slice(2)}`, HEAD],
  );
  if (s.versionTag) {
    db.run(
      `INSERT INTO dataset_versions (dataset_id, version, doi, source_version, source_version_basis)
       VALUES (?, '1.0.0', ?, ?, 'doi')`,
      [id, `10.82901/nemar.${id}.v1.0.0`, s.versionTag],
    );
  }
  db.run(
    `INSERT INTO publication_requests (dataset_id, requested_by, status, block_reason, requested_at,
                                       updated_at)
     VALUES (?, ?, ?, ?, datetime('now', '-30 minutes'), datetime('now', '-30 minutes'))`,
    [id, importerId, s.status ?? "requested", s.blockReason ?? null],
  );
  const requestId = db
    .query<{ id: number }, []>("SELECT MAX(id) AS id FROM publication_requests")
    .get()?.id as number;
  const r = s.screen === undefined ? report(id, "not-screened") : s.screen;
  if (r !== null) {
    db.run(
      `UPDATE publication_requests SET identifier_screen_status = ?, identifier_screen_report = ?,
              identifier_screen_at = datetime('now', '-10 minutes'),
              identifier_screen_emailed_at = datetime('now')
        WHERE id = ?`,
      [r.scan?.status ?? "error", JSON.stringify(r), requestId],
    );
  }
  files.set(id, { "dataset_description.json": s.description ?? DESCRIPTION_WITH_SOURCE });
  return requestId;
}

function row(id: number) {
  return db
    .query(
      `SELECT status, identifier_screen_ack_by, identifier_screen_ack_reason,
              identifier_screen_ack_at, identifier_screen_ack_automated, held_cause, held_detail,
              held_at, held_since, approval_requested_by
         FROM publication_requests WHERE id = ?`,
    )
    .get(id) as {
    status: string;
    identifier_screen_ack_by: number | null;
    identifier_screen_ack_reason: string | null;
    identifier_screen_ack_at: string | null;
    identifier_screen_ack_automated: number;
    held_cause: string | null;
    held_detail: string | null;
    held_at: string | null;
    held_since: string | null;
    approval_requested_by: number | null;
  };
}

const approvals = () => dispatches.filter((d) => d.event_type === "approve-publication");
const screens = () => dispatches.filter((d) => d.event_type === "run-identifier-screen");
const ackRows = () =>
  db
    .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'identifier_screen_acknowledged'")
    .get();
const candidate = (id: number) =>
  db
    .query(
      "SELECT id, status, requested_by, identifier_screen_status, identifier_screen_report, identifier_screen_ack_at FROM publication_requests WHERE id = ?",
    )
    .get(id) as Parameters<typeof recordMirrorAcknowledgment>[1]["row"];

function seedSnapshot(
  tag = "2.0.2",
  createdAt: string | null = "2026-12-01T00:00:00Z",
  firstSeenAt = "2026-12-02T00:00:00Z",
) {
  db.run(
    "INSERT INTO openneuro_snapshot_times (source_id, tag, created_at, first_seen_at) VALUES (?, ?, ?, ?)",
    ["ds003645", tag, createdAt, firstSeenAt],
  );
}

async function held(): Promise<HeldImportsResponse> {
  const res = await app.request(
    "/admin/imports/held",
    { headers: { Authorization: `Bearer ${ADMIN_KEY}`, "X-CLI-Version": "99.0.0" } },
    env(),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as HeldImportsResponse;
}

describe("the server acknowledges a mirror's unread formats and releases it", () => {
  const recordings = [
    {
      path: "sub-01/meg/sub-01_task-rest_meg.fif",
      key: "WORM--first.fif",
      word: "fif-person-field-unread",
    },
    {
      path: "sub-02/meg/sub-02_task-rest_meg.fif",
      key: "WORM--second.fif",
      word: "fif-person-field-unread",
    },
  ];
  const matchingScreen = async (datasetId = MIRROR, reason = "person-field-unread") => {
    const digest = await keySetDigestWeb(recordings.map(({ key }) => key));
    return {
      digest,
      screen: report(datasetId, "unchecked", {
        formats: {},
        partial: {
          reasons: [reason],
          byFormat: { fif: { files: 3, read: 1, partial: 2, failed: 0 } },
        },
        fifShortKeys: { count: 2, entries: 2, digest, unkeyed: 0 },
      }),
    };
  };

  test.each(["stored pair", "whole legacy list"])(
    "acknowledges the attested FIF set from a %s",
    async (basis) => {
      const { digest, screen } = await matchingScreen();
      const id = seed({ screen });
      if (basis === "stored pair") {
        db.run(
          "UPDATE import_jobs SET scrub_unchecked_keys = 2, scrub_unchecked_digest = ? WHERE dataset_id = ?",
          [digest, MIRROR],
        );
      } else {
        db.run(
          "UPDATE import_jobs SET scrub_unchecked = ?, scrub_unchecked_total = 2 WHERE dataset_id = ?",
          [JSON.stringify(recordings), MIRROR],
        );
      }
      expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
      const reason = row(id).identifier_screen_ack_reason;
      expect(reason).toContain("unchecked FIF:2 (attested keys)");
      expect(reason).not.toContain("partial read:person-field-unread");
      const audit = db
        .query<{ details: string }, []>(
          "SELECT details FROM audit_log WHERE action = 'identifier_screen_acknowledged'",
        )
        .get();
      expect(JSON.parse(audit?.details ?? "{}")).toMatchObject({
        fif_unchecked: { keys: 2, digest },
      });
      expect(audit?.details).not.toContain(recordings[0].key);
    },
  );

  test.each([
    "different digest",
    "unfinished job",
    "different import source",
    "unkeyed legacy entry",
    "truncated legacy list",
  ])("keeps the person-field hold with %s", async (basis) => {
    const { screen, digest } = await matchingScreen();
    const id = seed({ screen });
    if (
      basis === "different digest" ||
      basis === "unfinished job" ||
      basis === "different import source"
    ) {
      db.run(
        "UPDATE import_jobs SET status = ?, source = ?, scrub_unchecked_keys = 2, scrub_unchecked_digest = ? WHERE dataset_id = ?",
        [
          basis === "unfinished job" ? "preparing" : "complete",
          basis === "different import source" ? "other" : "openneuro",
          basis === "different digest"
            ? await keySetDigestWeb(["WORM--third.fif", "WORM--fourth.fif"])
            : digest,
          MIRROR,
        ],
      );
    } else {
      const list =
        basis === "unkeyed legacy entry"
          ? [recordings[0], { ...recordings[1], key: null }]
          : recordings;
      db.run(
        "UPDATE import_jobs SET scrub_unchecked = ?, scrub_unchecked_total = ? WHERE dataset_id = ?",
        [JSON.stringify(list), basis === "truncated legacy list" ? 3 : 2, MIRROR],
      );
    }
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_detail: "person_field_unread",
    });
    expect(ackRows()).toEqual({ n: 0 });
  });

  test.each([
    ["invalid unchecked recording JSON", "{", 2, null, "person-field-unread"],
    ["invalid unchecked recording list", "{}", null, null, "person-field-unread"],
    [
      "invalid unchecked recording key",
      JSON.stringify([recordings[0], { ...recordings[1], key: "invalid" }]),
      null,
      null,
      "person-field-unread",
    ],
    ["invalid key count", JSON.stringify(recordings), 0, null, "person-field-unread"],
    ["invalid key digest", JSON.stringify(recordings), 2, "invalid", "corrupt"],
  ] as const)("holds and reports %s", async (why, list, count, storedDigest, reason) => {
    const { screen, digest } = await matchingScreen(MIRROR, reason);
    const id = seed({ screen });
    db.run(
      `UPDATE import_jobs SET scrub_unchecked = ?, scrub_unchecked_total = 2,
                              scrub_unchecked_keys = ?, scrub_unchecked_digest = ? WHERE dataset_id = ?`,
      [list, count, count === null ? null : (storedDigest ?? digest), MIRROR],
    );

    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "no-rule",
      held_detail: `import attestation malformed: ${why}`,
      identifier_screen_ack_at: null,
    });
    expect(ackRows()).toEqual({ n: 0 });
  });

  test("holds a key count above the attested recording total", async () => {
    const { screen, digest } = await matchingScreen();
    const id = seed({ screen });
    db.run(
      `UPDATE import_jobs SET scrub_unchecked_total = 1, scrub_unchecked_keys = 2,
                              scrub_unchecked_digest = ? WHERE dataset_id = ?`,
      [digest, MIRROR],
    );
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "no-rule",
      held_detail: "import attestation malformed: invalid key count",
      identifier_screen_ack_at: null,
    });
    expect(ackRows()).toEqual({ n: 0 });
  });

  test("a depositor request with the same FIF evidence is never covered", async () => {
    const dataset = "nm003645";
    const { screen, digest } = await matchingScreen(dataset);
    const id = seed({ dataset, screen });
    db.run(
      "UPDATE import_jobs SET scrub_unchecked_keys = 2, scrub_unchecked_digest = ? WHERE dataset_id = ?",
      [digest, dataset],
    );
    expect(await evaluateMirrorAck(env(), dataset, candidate(id))).toEqual({
      kind: "held",
      cause: "no-rule",
      detail: "not a mirror",
    });
    expect(await releaseHeldImport(env(), dataset, "screen-callback")).toBe("not-mirror");
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("an unread import attestation retries without deciding the screen", async () => {
    const { screen } = await matchingScreen();
    const id = seed({ screen });
    const throwing = interceptingD1(d1, (sql) => {
      if (sql.includes("SELECT status, scrub_unchecked_keys")) throw new Error("D1 down");
    });
    expect(await releaseHeldImport(env(true, { DB: throwing }), MIRROR, "screen-callback")).toBe(
      "acknowledgment-needed",
    );
    expect(row(id)).toMatchObject({
      held_cause: "screen-missing",
      held_detail: "retry: import attestation unread",
      identifier_screen_ack_at: null,
    });
    expect(ackRows()).toEqual({ n: 0 });
  });

  test("an unread-format mirror, CC0 upstream from its derived OpenNeuro DOI: acknowledged under the importer, released once", async () => {
    seedSnapshot("2.1.0");
    // No SourceDatasets: the upstream comes from source_id and the recorded tag of the version
    // whose git tag is the screened commit.
    const id = seed({ description: DESCRIPTION_NO_SOURCE, versionTag: "2.0.2" });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    const r = row(id);
    expect(r.identifier_screen_ack_by).toBe(importerId);
    expect(r.identifier_screen_ack_automated).toBe(1);
    expect(r.identifier_screen_ack_reason).toBe(
      `public-upstream: same recordings as ${UPSTREAM} (cc0 1.0, read from openneuro); not read by NEMAR: .set; policy ${POLICY}`,
    );
    expect(r.held_cause).toBe("unread-format");
    expect(r.approval_requested_by).toBe(importerId);
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]?.client_payload).toMatchObject({ dataset_id: MIRROR, request_id: id });
    const audit = db
      .query(
        "SELECT user_id, details FROM audit_log WHERE action = 'identifier_screen_acknowledged'",
      )
      .all() as { user_id: number; details: string }[];
    expect(audit).toHaveLength(1);
    expect(audit[0]?.user_id).toBe(importerId);
    const details = JSON.parse(audit[0]?.details as string);
    expect(details).toMatchObject({
      via: "import-auto-ack",
      automated: true,
      upstream: UPSTREAM,
      upstream_basis: "version",
    });
    expect(details.lineage.sources[0]).toMatchObject({ id: UPSTREAM, origin: "mirror" });
    // Once: a second trigger finds the run claimed, and records no second acknowledgment.
    expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("in-flight");
    expect(approvals()).toHaveLength(1);
    expect(ackRows()).toEqual({ n: 1 });
  });

  test("the tag the mirror's own SourceDatasets names; image and document files acknowledged", async () => {
    seedSnapshot("2.1.0");
    trees.set(MIRROR, [...PLAIN_TREE, "code/plot_erp.png"]);
    const id = seed({
      screen: report(MIRROR, "review", { kinds: { "image-or-document-file": 1 }, formats: {} }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    const r = row(id);
    expect(r.held_cause).toBe("image-or-document");
    expect(r.identifier_screen_ack_reason).toBe(
      `public-upstream: same recordings as ${UPSTREAM} (cc0 1.0, read from openneuro); not read by NEMAR: none; images/documents acknowledged; policy ${POLICY}`,
    );
    expect(approvals()).toHaveLength(1);
    const audit = db
      .query<{ details: string }, []>(
        "SELECT details FROM audit_log WHERE action = 'identifier_screen_acknowledged'",
      )
      .get();
    expect(JSON.parse(audit?.details ?? "null")).toMatchObject({ upstream_basis: "own-entry" });
  });

  test("a recorded OpenNeuro snapshot supplies the license for an unread format without a pinned tag", async () => {
    seedSnapshot();
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    const outcome = await releaseHeldImport(env(), MIRROR, "screen-callback");
    expect(row(id)).toMatchObject({
      held_cause: "unread-format",
      identifier_screen_ack_automated: 1,
    });
    expect(outcome).toBe("released");
    const audit = db
      .query<{ details: string }, []>(
        "SELECT details FROM audit_log WHERE action = 'identifier_screen_acknowledged'",
      )
      .get();
    expect(JSON.parse(audit?.details ?? "null")).toMatchObject({
      upstream: UPSTREAM,
      upstream_basis: "openneuro-snapshot",
    });
  });

  test.each([
    ["2026-12-02T00:00:00Z", NEWER_UPSTREAM],
    [null, UPSTREAM],
  ])("orders snapshots by creation time, including %s", async (createdAt, expectedDoi) => {
    seedSnapshot();
    seedSnapshot("2.1.0", createdAt);
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).identifier_screen_ack_reason).toContain(`same recordings as ${expectedDoi} (`);
  });

  test("orders snapshots with the same creation time by first-seen time", async () => {
    seedSnapshot();
    seedSnapshot("2.1.0", "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z");
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).identifier_screen_ack_reason).toContain(
      `same recordings as ${NEWER_UPSTREAM} (`,
    );
  });

  test("recording dates: the import's own SourceDatasets entry is the credit, and they are acknowledged", async () => {
    const id = seed({
      screen: report(MIRROR, "review", { kinds: { "edf-startdate": 4 }, formats: {}, edf: 4 }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).held_cause).toBe("dates");
    expect(row(id).identifier_screen_ack_reason).toBe(
      `public-upstream: declares upstream ${UPSTREAM} (cc0 1.0, open access), credited in SourceDatasets; not read by NEMAR: none; acknowledged: edf-startdate; policy ${POLICY}`,
    );
  });

  test("the commit's own SourceDatasets tag wins over an older recorded version's", async () => {
    // A re-import of a newer snapshot: the version row still records the first one.
    const id = seed({ versionTag: "1.0.0" });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).identifier_screen_ack_reason).toContain(`same recordings as ${UPSTREAM} `);
  });

  test("the tick acknowledges a mirror whose callback never decided it", async () => {
    const id = seed();
    const result = await sweepHeldImports(env());
    expect(result.released).toBe(1);
    expect(row(id).identifier_screen_ack_automated).toBe(1);
    expect(approvals()).toHaveLength(1);
  });

  test("a person's acknowledgment is theirs, never marked automated", async () => {
    const id = seed();
    db.run(
      `UPDATE publication_requests SET identifier_screen_ack_by = ?, identifier_screen_ack_at = datetime('now'),
              identifier_screen_ack_reason = 'read by hand' WHERE id = ?`,
      [otherAdminId, id],
    );
    expect(await releaseHeldImport(env(), MIRROR, "acknowledgment")).toBe("released");
    expect(row(id).identifier_screen_ack_automated).toBe(0);
    expect(row(id).approval_requested_by).toBe(otherAdminId);
  });
});

describe("what is never acknowledged, and the cause it is held for", () => {
  test("a BIDS photograph in the tree is photo-or-face, held for a person", async () => {
    trees.set(MIRROR, [...PLAIN_TREE, "sub-01/eeg/sub-01_photo.jpg"]);
    const id = seed({ screen: report(MIRROR, "not-screened", { photos: 1 }) });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(row(id).held_cause).toBe("photo-or-face");
    expect(dispatches).toEqual([]);
  });

  test("a BIDS photograph only in the history is photo-or-face: the screen's count says so", async () => {
    // The tree holds no photograph; the screen counted one over the tree and the history.
    const id = seed({ screen: report(MIRROR, "not-screened", { photos: 1 }) });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "photo-or-face",
      held_detail: "photo_file",
      identifier_screen_ack_at: null,
    });
    expect(dispatches).toEqual([]);
  });

  test("a screen that did not count BIDS photographs holds the mirror as photo-or-face", async () => {
    const id = seed({ screen: report(MIRROR, "not-screened", { photos: null }) });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id).held_cause).toBe("photo-or-face");
    expect(row(id).held_detail).toBe("the screen did not count BIDS photographs");
  });

  test("a face file by name is photo-or-face", async () => {
    trees.set(MIRROR, [...PLAIN_TREE, "stimuli/face_01.png"]);
    const id = seed({
      screen: report(MIRROR, "review", { kinds: { "image-or-document-file": 1 } }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("acknowledgment-needed");
    expect(row(id).held_cause).toBe("photo-or-face");
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("an image or document file only in the history, which the server cannot name, is photo-or-face", async () => {
    trees.set(MIRROR, [...PLAIN_TREE, "code/plot_erp.png"]);
    // The screen counted two image or document files, tree and history; the tree holds one.
    const id = seed({
      screen: report(MIRROR, "review", { kinds: { "image-or-document-file": 2 } }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("acknowledgment-needed");
    expect(row(id).held_cause).toBe("photo-or-face");
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("a requester who is no longer an active administrator: no acknowledgment is recorded", async () => {
    const id = seed();
    db.run("UPDATE users SET role = 'member' WHERE id = ?", [importerId]);
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "release-gate",
      held_detail: "clicker-not-admin",
    });
    expect(ackRows()).toEqual({ n: 0 });
    // The record's own guard refuses the demoted account too, whoever calls it.
    expect(
      await recordMirrorAcknowledgment(d1, {
        datasetId: MIRROR,
        row: candidate(id),
        clickerId: importerId,
        reason: "x",
        cause: "unread-format",
        details: {},
      }),
    ).toBe(false);
    expect(ackRows()).toEqual({ n: 0 });
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("no known upstream snapshot is license-unknown, never acknowledged", async () => {
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id).held_cause).toBe("license-unknown");
    expect(row(id).held_detail).toBe(
      "no OpenNeuro snapshot is recorded; SourceDatasets names none, no version records one",
    );
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(dispatches).toEqual([]);
  });

  test("a recorded non-source tag is unusable for the license lookup", async () => {
    seedSnapshot("2.1.0-rc1");
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail:
        "no recorded OpenNeuro snapshot has a usable tag; SourceDatasets names none, no version records one",
      identifier_screen_ack_at: null,
    });
    expect(registries.requests).toEqual([]);
  });

  test("a newer snapshot with a non-source tag gives way to an older usable one", async () => {
    seedSnapshot();
    seedSnapshot("2.1.0-rc1", "2026-12-02T00:00:00Z");
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).identifier_screen_ack_reason).toContain(`same recordings as ${UPSTREAM} (`);
  });

  test("a snapshot no registry holds gives way to the next older one", async () => {
    seedSnapshot();
    seedSnapshot("2.1.0", "2026-12-02T00:00:00Z");
    registries.override("openneuro.ds003645.v2.1.0", { status: 404 });
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).identifier_screen_ack_reason).toContain(`same recordings as ${UPSTREAM} (`);
    const audit = db
      .query<{ details: string }, []>(
        "SELECT details FROM audit_log WHERE action = 'identifier_screen_acknowledged'",
      )
      .get();
    expect(JSON.parse(audit?.details ?? "null")).toMatchObject({
      upstream: UPSTREAM,
      upstream_basis: "openneuro-snapshot",
    });
  });

  test("when no recorded snapshot resolves, the hold is final license-unknown", async () => {
    seedSnapshot();
    seedSnapshot("2.1.0", "2026-12-02T00:00:00Z");
    registries.override("openneuro.ds003645.v2.1.0", { status: 404 });
    registries.override("openneuro.ds003645.v2.0.2", { status: 404 });
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail:
        "no recorded OpenNeuro snapshot resolves; SourceDatasets names none, no version records one",
      identifier_screen_ack_at: null,
    });
    expect((await sweepHeldImports(env())).tried).toBe(0);
  });

  test("at most five recorded snapshots are read; past them the hold says so", async () => {
    const tags = ["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4", "3.0.5"];
    tags.forEach((tag, i) => {
      seedSnapshot(tag, `2026-12-0${9 - i}T00:00:00Z`);
      registries.override(`openneuro.ds003645.v${tag}`, { status: 404 });
    });
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail:
        "the first 5 recorded OpenNeuro snapshots do not resolve; SourceDatasets names none, no version records one",
      identifier_screen_ack_at: null,
    });
    // The oldest, sixth snapshot is never asked for.
    expect(registries.requests.some((r) => r.includes("openneuro.ds003645.v3.0.4"))).toBe(true);
    expect(registries.requests.some((r) => r.includes("openneuro.ds003645.v3.0.5"))).toBe(false);
  });

  test.each([
    ["own-entry", DESCRIPTION_WITH_SOURCE, undefined],
    ["version", DESCRIPTION_NO_SOURCE, "2.0.2"],
  ])(
    "a pinned tag (%s) no registry holds is held on its lineage, never as an unresolved recorded snapshot",
    async (_basis, description, versionTag) => {
      // A newer recorded snapshot would resolve: a pinned tag never gives way to it.
      seedSnapshot("2.1.0", "2026-12-02T00:00:00Z");
      registries.override("openneuro.ds003645.v2.0.2", { status: 404 });
      const id = seed({ description, versionTag });
      expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe(
        "acknowledgment-needed",
      );
      expect(row(id)).toMatchObject({
        held_cause: "license-unknown",
        held_detail: "lineage_outcome",
        identifier_screen_ack_at: null,
      });
      expect(registries.requests.some((q) => q.includes("openneuro.ds003645.v2.1.0"))).toBe(false);
    },
  );

  test("a snapshot whose registry did not answer is asked again, never the older one", async () => {
    seedSnapshot();
    seedSnapshot("2.1.0", "2026-12-02T00:00:00Z");
    registries.override("openneuro.ds003645.v2.1.0", { status: 503 });
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail: "retry: a registry did not answer",
      identifier_screen_ack_at: null,
    });
    expect(registries.requests.some((r) => r.includes("openneuro.ds003645.v2.0.2"))).toBe(false);
  });

  test("a mirror held before the recorded snapshots were read is evaluated again by the sweep", async () => {
    seedSnapshot();
    const id = seed({ description: DESCRIPTION_NO_SOURCE });
    // The final detail the server stamped before it read the recorded OpenNeuro snapshots, after
    // the screen it holds: nothing else would take the request again.
    db.run(
      `UPDATE publication_requests SET held_cause = 'license-unknown',
              held_detail = 'no snapshot tag: SourceDatasets names none, no version records one',
              held_at = datetime('now'), held_since = datetime('now'),
              auto_release_tried_at = datetime('now')
        WHERE id = ?`,
      [id],
    );
    const result = await sweepHeldImports(env());
    expect(result).toMatchObject({ tried: 1, released: 1 });
    expect(row(id)).toMatchObject({
      held_cause: "unread-format",
      identifier_screen_ack_automated: 1,
    });
    expect(approvals()).toHaveLength(1);
  });

  test("a re-pull whose description names no tag: a version of another commit is not its snapshot", async () => {
    // The recorded version's tag is another commit than the screened one.
    refCommits.set("v1.0.0", MOVED);
    const id = seed({ description: DESCRIPTION_NO_SOURCE, versionTag: "2.0.2" });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id).held_cause).toBe("license-unknown");
    expect(row(id).held_detail).toBe(
      "no OpenNeuro snapshot is recorded; SourceDatasets names none, and version v1.0.0 is not the screened commit",
    );
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("a version tag GitHub says is not there is final; a tag read that failed is asked again", async () => {
    refCommits.set("v1.0.0", "404");
    const id = seed({ description: DESCRIPTION_NO_SOURCE, versionTag: "2.0.2" });
    await releaseHeldImport(env(), MIRROR, "screen-callback");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail:
        "no OpenNeuro snapshot is recorded; SourceDatasets names none, and version tag v1.0.0 does not exist",
    });
    seedSnapshot();
    refCommits.set("v1.0.0", "422");
    await releaseHeldImport(env(), MIRROR, "screen-callback");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail: "retry: version tag v1.0.0 unread",
    });
  });

  test("an upstream whose license is not the snapshot's own is license-unknown, and never retried", async () => {
    // The dataset names a Dataverse record (CC0, compatible, read from its own record) before its
    // own snapshot: the rule would name that record, so the server does not acknowledge.
    const id = seed({
      description: JSON.stringify({
        Name: "x",
        License: "CC0",
        SourceDatasets: [{ DOI: "10.7910/DVN/29379" }],
      }),
      versionTag: "2.0.2",
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "license-unknown",
      held_detail: "not_own_upstream",
    });
    expect(row(id).identifier_screen_ack_at).toBeNull();
    // The tick does not take it again: the refusal is about what was read, not a failed read.
    expect((await sweepHeldImports(env())).tried).toBe(0);
  });

  test("an upstream access nobody could read is asked again, never a dates hold", async () => {
    // DataCite answers the snapshot with its license (so the lineage reads it from DataCite),
    // then cannot be reached for its access rights.
    const recorded = JSON.parse(
      readFileSync(
        join(import.meta.dir, "../../test/fixtures/license-lineage/01-datacite-openneuro-cc0.json"),
        "utf-8",
      ),
    );
    recorded.data.attributes.rightsList = [
      {
        rights: "Creative Commons Zero v1.0 Universal",
        rightsUri: "https://creativecommons.org/publicdomain/zero/1.0/legalcode",
        rightsIdentifier: "cc0-1.0",
      },
    ];
    registries.override("openneuro.ds003645.v2.0.2", {
      status: 200,
      body: JSON.stringify(recorded),
      times: 1,
    });
    registries.override("openneuro.ds003645.v2.0.2", { status: 503 });
    const id = seed({
      screen: report(MIRROR, "review", { kinds: { "edf-startdate": 4 }, formats: {}, edf: 4 }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id).held_cause).toBe("dates");
    expect(row(id).held_detail).toBe("retry: upstream access unknown");
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("an exhausted annotations budget holds the mirror for manual review", async () => {
    const screen = report(MIRROR, "unchecked", {
      kinds: { "edf-startdate": 1 },
      formats: {},
      edf: 1,
      partial: {
        reasons: ["annotations-budget"],
        byFormat: { edf: { files: 1, read: 0, partial: 1, failed: 0 } },
      },
    });
    const id = seed({ screen });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "no-rule",
      held_detail: "annotations_budget",
    });
    // The mirror's no-rule fallback would otherwise hide a missing explicit classification.
    expect(causeOfRefusal("annotations_budget", screen, null)).toBe("no-rule");
  });

  test("a FIF read left partial by a person field is never acknowledged; a FIF date is", async () => {
    const fifPartial = (reason: string) =>
      report(MIRROR, "unchecked", {
        kinds: { "fif-meas-date": 1 },
        formats: {},
        partial: {
          reasons: [reason],
          byFormat: { fif: { files: 1, read: 0, partial: 1, failed: 0 } },
        },
      });
    // A name tag that is not a string, or one cut at the string bound: the reader says
    // `person-field-unread`, which no credit covers (lead ruling 2026-12-03).
    const id = seed({ screen: fifPartial("person-field-unread") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "no-rule",
      held_detail: "person_field_unread",
    });
    // The same file cut by a byte bound elsewhere, its measurement date credited: acknowledged.
    db.run("DELETE FROM publication_requests");
    db.run("DELETE FROM import_jobs");
    db.run("DELETE FROM datasets");
    const credited = seed({ screen: fifPartial("limit") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(credited).identifier_screen_ack_reason).toContain(
      "acknowledged: fif-meas-date, partial read:limit",
    );
  });

  // Each date reader's own verdict on a file that leaves a person field unread (ADR 0157), read
  // as the screen reads it, is what the mirror's report carries: held, never acknowledged.
  const FIXTURES = join(import.meta.dir, "../../test/fixtures");
  const fixture = (path: string) => new Uint8Array(readFileSync(join(FIXTURES, path)));
  const fixtureText = (path: string) => new TextDecoder().decode(fixture(path));
  const padded = (text: string) =>
    new TextEncoder().encode(`${text}\n${"; padding\n".repeat(TEXT_HEADER_MAX_BYTES / 10)}`);
  async function readerVerdict(
    reader: FormatReader,
    bytes: Uint8Array,
    path: string,
    limits: ReaderLimits = limitsFor(reader, path),
  ): Promise<string> {
    const result = await reader.scan(cachedSource(bufferSource(bytes), limits), path, limits);
    expect(result.coverage).toBe("partial");
    return result.incomplete as string;
  }
  async function expectHeldFor(reader: string, kind: string, reason: string): Promise<void> {
    expect(reason).toBe("person-field-unread");
    const id = seed({
      screen: report(MIRROR, "unchecked", {
        kinds: { [kind]: 1 },
        formats: {},
        partial: {
          reasons: [reason],
          byFormat: { [reader]: { files: 1, read: 0, partial: 1, failed: 0 } },
        },
      }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    // Its own detail: no acknowledgment covers it and a re-run will not clear it.
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "no-rule",
      held_detail: "person_field_unread",
    });
    expect(approvals()).toEqual([]);
  }

  test("a SNIRF tag the walker did not read is never acknowledged", async () => {
    const reason = await readerVerdict(
      SNIRF_READER,
      fixture("hdf5/snirf-tag-filtered.snirf"),
      "sub-07/nirs/sub-07_task-rest_nirs.snirf",
    );
    await expectHeldFor("snirf", "snirf-measurement-date", reason);
  });

  test("a NIRx header past 1 MiB, whose rest can hold a subject block, is never acknowledged", async () => {
    const path = "sub-01/nirs/NIRS-2019-10-02_003.hdr";
    const header = fixtureText("text-headers/nirx/NIRS-2019-10-02_003.hdr");
    const reason = await readerVerdict(NIRX_READER, padded(header), path);
    await expectHeldFor("nirx", "nirx-header-date", reason);
    // Twin: a Date= past the text bound names no person; the reader says `limit`, credited.
    db.run("DELETE FROM publication_requests");
    db.run("DELETE FROM import_jobs");
    db.run("DELETE FROM datasets");
    const longDate = header.replace('Date="Wed, Oct 2, 2019"', `Date="${"9".repeat(5000)}"`);
    const limit = await readerVerdict(NIRX_READER, new TextEncoder().encode(longDate), path);
    expect(limit).toBe("limit");
    const credited = seed({
      screen: report(MIRROR, "unchecked", {
        kinds: { "nirx-header-date": 1 },
        formats: {},
        partial: {
          reasons: [limit],
          byFormat: { nirx: { files: 1, read: 0, partial: 1, failed: 0 } },
        },
      }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(credited).identifier_screen_ack_reason).toContain("partial read:limit");
  });

  test("a BrainVision header past 1 MiB, whose rest can hold a comment, is never acknowledged", async () => {
    const header = fixtureText("text-headers/brainvision/test.vhdr");
    const reason = await readerVerdict(BRAINVISION_READER, padded(header), "sub-01/eeg/test.vhdr");
    await expectHeldFor("brainvision", "brainvision-segment-date", reason);
  });

  test("a FIF walk a byte bound stopped before its measurement info closed is never acknowledged", async () => {
    const reason = await readerVerdict(
      FIF_READER,
      fixture("fif/sub-A0523_edited_meg.fif"),
      "sub-A0523/meg/sub-A0523_task-x_meg.fif",
      { ...FIF_READER.limits, maxBytes: 100_000 },
    );
    await expectHeldFor("fif", "fif-meas-date", reason);
  });

  test("a NIfTI-2 header without its magic, its extensions unread, is never acknowledged", async () => {
    const bytes = fixture("nifti/row_major.dconn.nii").slice();
    bytes.fill(0, 4, 8);
    const reason = await readerVerdict(NIFTI_READER, bytes, "sub-01/anat/sub-01_T1w.nii");
    await expectHeldFor("nifti", "nifti-dicom-date", reason);
  });

  test("a MEF3 read left partial by a person field is never acknowledged; a MEF3 date is", async () => {
    // The real reader over real MEF3 metadata (test/fixtures/mef3): what it says is what the
    // report carries, so a reader that called a cut subject name a credited reason fails here.
    const mef3Dir = join(import.meta.dir, "..", "..", "test", "fixtures", "mef3");
    const session = "sub-c02_ses-Longterm_task-Stimulation_acq-Stim612001_run-72_ieeg.mefd";
    const subjectTmet = `edited/${session}/subject.timd/subject-000000.segd/subject-000000.tmet`;
    const realTmet = readdirSync(join(mef3Dir, session), { recursive: true })
      .map(String)
      .find((f) => f.endsWith(".tmet")) as string;
    const scanMef3 = (bytes: Uint8Array, path: string) =>
      MEF3_READER.scan(bufferSource(bytes), path, MEF3_READER.limits);
    // Cut inside subject_name_1: the subject's names are not read.
    const subject = new Uint8Array(readFileSync(join(mef3Dir, subjectTmet)));
    const cut = await scanMef3(subject.slice(0, 13_350), subjectTmet);
    expect(cut.coverage).toBe("partial");
    const id = seed({
      screen: report(MIRROR, "unchecked", {
        formats: {},
        partial: {
          reasons: [cut.incomplete as string],
          byFormat: { mef3: { files: 1, read: 0, partial: 1, failed: 0 } },
        },
      }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "no-rule",
      held_detail: "person_field_unread",
    });
    // A real session read in full: its start date alone, credited and acknowledged.
    db.run("DELETE FROM publication_requests");
    db.run("DELETE FROM import_jobs");
    db.run("DELETE FROM datasets");
    const real = await scanMef3(
      new Uint8Array(readFileSync(join(mef3Dir, session, realTmet))),
      `${session}/${realTmet}`,
    );
    expect(real.coverage).toBe("complete");
    expect(real.findings.map((f) => f.kind)).toEqual(["mef3-start-date"]);
    const credited = seed({
      screen: report(MIRROR, "review", { kinds: { "mef3-start-date": 1 }, formats: {} }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(credited).identifier_screen_ack_reason).toContain("acknowledged: mef3-start-date");
  });

  /** A screen read short of `reasons` on one date reader, SNIRF (its date is credited). */
  const shortOn = (...reasons: string[]) =>
    report(MIRROR, "unchecked", {
      kinds: { "snirf-measurement-date": 1 },
      formats: {},
      partial: {
        reasons,
        byFormat: { snirf: { files: 2, read: 1, partial: 1, failed: 0 } },
      },
    });

  /** The re-screen reports: its result stored as the screen callback stores it. */
  const screenReports = (id: number, r: ScreenReport) =>
    db.run(
      `UPDATE publication_requests
          SET identifier_screen_status = ?, identifier_screen_report = ?,
              identifier_screen_at = datetime('now', '+1 second')
        WHERE id = ?`,
      [r.scan?.status ?? null, JSON.stringify(r), id],
    );

  test("(a) a mirror short only on time is re-screened once; read in full, it is released", async () => {
    // Time and unread recordings are never credited (ADR 0157, lead ruling 2026-12-03): a file
    // stopped on the clock can hide a person field of any reader. Both are transient, so the
    // request's one re-screen is spent on them before a person is asked.
    const id = seed({ screen: shortOn("time") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    expect(screens()).toHaveLength(1);
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "screen-missing",
      held_detail: "retry: rescreened",
    });
    screenReports(
      id,
      report(MIRROR, "review", { kinds: { "snirf-measurement-date": 1 }, formats: {} }),
    );
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(id).identifier_screen_ack_reason).toContain("acknowledged: snirf-measurement-date");
    expect(screens()).toHaveLength(1);
  });

  test("(b) short on time twice: held no-rule after exactly one re-screen, never a second", async () => {
    const id = seed({ screen: shortOn("time") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    screenReports(id, shortOn("time"));
    for (const trigger of ["screen-callback", "sweep"] as const) {
      expect(await releaseHeldImport(env(), MIRROR, trigger)).toBe("acknowledgment-needed");
      expect(row(id)).toMatchObject({
        identifier_screen_ack_at: null,
        held_cause: "no-rule",
        held_detail: "screen_incomplete: time, re-screened",
      });
    }
    expect(screens()).toHaveLength(1);
    // The held queue names it, so a person sees the re-screen was spent.
    expect((await held()).held[0]).toMatchObject({
      cause: "no-rule",
      held_detail: "screen_incomplete: time, re-screened",
    });
    // Its twin short on a credited size limit is acknowledged at once.
    db.run("DELETE FROM publication_requests");
    db.run("DELETE FROM import_jobs");
    db.run("DELETE FROM datasets");
    const credited = seed({ screen: shortOn("limit") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(credited).identifier_screen_ack_reason).toContain("partial read:limit");
  });

  test("(c) short on encrypted or person-field-unread, alone or with time: held at once, no re-screen", async () => {
    for (const reasons of [
      ["encrypted"],
      ["person-field-unread"],
      ["time", "encrypted"],
      ["time", "person-field-unread"],
    ]) {
      db.run("DELETE FROM publication_requests");
      db.run("DELETE FROM import_jobs");
      db.run("DELETE FROM datasets");
      const id = seed({ screen: shortOn(...reasons) });
      expect([reasons, await releaseHeldImport(env(), MIRROR, "screen-callback")]).toEqual([
        reasons,
        "acknowledgment-needed",
      ]);
      // A person field unread is named on its own (it never clears on a re-run); the rest are
      // screen_incomplete.
      const detail = reasons.includes("person-field-unread")
        ? "person_field_unread"
        : "screen_incomplete";
      expect(row(id)).toMatchObject({ held_cause: "no-rule", held_detail: detail });
    }
    expect(screens()).toEqual([]);
  });

  test("short on time and a credited limit: re-screened, since only the time gap keeps it", async () => {
    seed({ screen: shortOn("limit", "time") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    expect(screens()).toHaveLength(1);
  });

  test("short on time with MATLAB files queued: re-screened once, whatever reader fell short", async () => {
    const id = seed({
      screen: report(MIRROR, "unchecked", {
        formats: {},
        partial: {
          reasons: ["time"],
          byFormat: { mat: { files: 4, read: 1, partial: 3, failed: 0 } },
        },
      }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    expect(screens()).toHaveLength(1);
    expect(row(id).held_detail).toBe("retry: rescreened");
  });

  test("short on time but held anyway (a BIDS photograph, an unmeasured image): held at once, no re-screen", async () => {
    trees.set(MIRROR, [...PLAIN_TREE, "sub-01/eeg/sub-01_photo.jpg"]);
    const photo = seed({ screen: shortOn("time") });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(photo)).toMatchObject({ held_cause: "photo-or-face", held_detail: "photo_file" });
    db.run("DELETE FROM publication_requests");
    db.run("DELETE FROM import_jobs");
    db.run("DELETE FROM datasets");
    trees.delete(MIRROR);
    const images = report(MIRROR, "unchecked", {
      kinds: { "snirf-measurement-date": 1, "image-or-document-file": 2 },
      formats: {},
      partial: {
        reasons: ["time"],
        byFormat: { snirf: { files: 2, read: 1, partial: 1, failed: 0 } },
      },
    });
    const unmeasured = seed({ screen: images });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(unmeasured)).toMatchObject({
      held_cause: "photo-or-face",
      held_detail: "not_measured",
    });
    expect(screens()).toEqual([]);
  });

  test("a stale re-screen, then a screen short on time: the one re-screen is spent, held", async () => {
    heads.set(MIRROR, MOVED);
    const id = seed();
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    heads.set(MIRROR, HEAD);
    screenReports(id, shortOn("time"));
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "no-rule",
      held_detail: "screen_incomplete: time, re-screened",
    });
    expect(screens()).toHaveLength(1);
  });

  test("a transient re-screen whose start fails: no release, and the failed starts are bounded", async () => {
    screenDispatchStatus = 500;
    const id = seed({ screen: shortOn("time") });
    const outcomes: string[] = [];
    for (let i = 0; i < RESCREEN_MAX_FAILED_STARTS + 2; i++) {
      outcomes.push(await releaseHeldImport(env(), MIRROR, "sweep"));
    }
    expect(outcomes.slice(0, RESCREEN_MAX_FAILED_STARTS)).toEqual(
      Array(RESCREEN_MAX_FAILED_STARTS).fill("rescreen-failed"),
    );
    expect(outcomes.slice(RESCREEN_MAX_FAILED_STARTS)).toEqual([
      "rescreen-spent",
      "rescreen-spent",
    ]);
    expect(approvals()).toEqual([]);
    expect(screens()).toEqual([]);
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("a transient gap whose re-screen starts already failed too often: held with the spent detail", async () => {
    // Failed starts counted by earlier triggers (a dispatch outage), then a stored screen short on
    // time: the re-screen is spent all the same, and the hold says so.
    const id = seed({ screen: shortOn("time") });
    for (let i = 0; i < RESCREEN_MAX_FAILED_STARTS; i++) {
      db.run(
        `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
         VALUES (NULL, ?, 'dataset', ?, ?)`,
        [RESCREEN_FAILED_AUDIT_ACTION, MIRROR, JSON.stringify({ request_id: id })],
      );
    }
    expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "no-rule",
      held_detail: "screen_incomplete: time, re-screened",
    });
    expect(screens()).toEqual([]);
  });

  test("a paced batch's screen short on time is held at once through the callback: no re-screen", async () => {
    // The owner's paced re-screen (screen-batch) was this request's re-screen already.
    const id = seed({ screen: null });
    db.run(`INSERT INTO screen_batches (id, created_by, total, selection) VALUES (7, ?, 1, '[]')`, [
      importerId,
    ]);
    db.run(
      `UPDATE publication_requests SET identifier_screen_status = 'pending',
              identifier_screen_nonce = 'batch-nonce', identifier_screen_batch_id = 7 WHERE id = ?`,
      [id],
    );
    const token = await signIdentifierScreenCallbackToken(
      { datasetId: MIRROR, requestId: id, nonce: "batch-nonce" },
      "import-auto-ack-secret",
    );
    const res = await app.request(
      "/webhooks/identifier-screen-result",
      {
        method: "POST",
        headers: { "X-Webhook-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ dataset_id: MIRROR, request_id: id, report: shortOn("time") }),
      },
      env(),
    );
    expect(res.status).toBe(200);
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "no-rule",
      held_detail: "screen_incomplete: time, re-screened",
    });
    expect(dispatches.filter((d) => d.event_type !== "run-publication-review")).toEqual([]);
  });

  test("a mirror short only on unread recordings is re-screened once, then held; an unread format is released", async () => {
    // A recording of a format the scanner reads that was not read hides its person fields
    // (ADR 0157, lead ruling 2026-12-03). The owner's unread-FORMAT acknowledgment is untouched.
    const unread = report(MIRROR, "unchecked", {
      kinds: { "snirf-measurement-date": 1 },
      formats: {},
      partial: {
        reasons: ["recordings-unread"],
        byFormat: { snirf: { files: 2, read: 1, partial: 0, failed: 1 } },
      },
    });
    const id = seed({ screen: unread });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    screenReports(id, unread);
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "no-rule",
      held_detail: "screen_incomplete: recordings-unread, re-screened",
    });
    expect(screens()).toHaveLength(1);
    db.run("DELETE FROM publication_requests");
    db.run("DELETE FROM import_jobs");
    db.run("DELETE FROM datasets");
    const format = seed({ screen: report(MIRROR, "review", { formats: { ".set": 2 } }) });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("released");
    expect(row(format)).toMatchObject({ held_cause: "unread-format" });
    expect(row(format).identifier_screen_ack_reason).toContain("not read by NEMAR: .set");
  });

  test("a direct identifier is never acknowledged: direct-identifier", async () => {
    const id = seed({
      screen: report(MIRROR, "direct-identifiers", { kinds: { "edf-patient-name": 1 } }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("screen-blocks");
    expect(row(id).held_cause).toBe("direct-identifier");
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(dispatches).toEqual([]);
  });

  test("findings: no rule, a scrub fix, a date slot with text", async () => {
    const cases: [Record<string, number>, string][] = [
      [{ "local-user-path": 1, "image-or-document-file": 1 }, "no-rule"],
      [{ "edf-annotation-name": 1 }, "no-rule"],
      [{ "json-identifier-key": 2 }, "scrub-needed"],
      [{ "edf-startdate-unparsed": 1 }, "dates"],
    ];
    for (const [kinds, cause] of cases) {
      db.run("DELETE FROM publication_requests");
      db.run("DELETE FROM import_jobs");
      db.run("DELETE FROM datasets");
      const id = seed({ screen: report(MIRROR, "review", { kinds }) });
      expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("acknowledgment-needed");
      expect([kinds, row(id).held_cause]).toEqual([kinds, cause]);
      expect(row(id).identifier_screen_ack_at).toBeNull();
    }
    expect(dispatches).toEqual([]);
  });

  test("a stale screen is re-run once, screen-missing until it reports", async () => {
    heads.set(MIRROR, MOVED);
    const id = seed();
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    expect(screens()).toHaveLength(1);
    // Waiting for a verdict, not a refusal: a retry the tick takes again.
    expect(row(id)).toMatchObject({
      held_cause: "screen-missing",
      held_detail: "retry: rescreened",
    });
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("the tick takes up a re-screen's needs-acknowledgment result the callback never released", async () => {
    heads.set(MIRROR, MOVED);
    const id = seed();
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("rescreened");
    // The re-screen reports at the new head and the result is stored, and the release is never
    // called (a callback that died after the store). The tick tried this request just now, so only
    // a stamp older than the screen can bring it back.
    heads.set(MIRROR, HEAD);
    const r = report(MIRROR, "not-screened");
    db.run(
      `UPDATE publication_requests
          SET identifier_screen_status = 'not-screened', identifier_screen_report = ?,
              identifier_screen_at = datetime('now', '+1 second'),
              auto_release_tried_at = datetime('now')
        WHERE id = ?`,
      [JSON.stringify(r), id],
    );
    expect((await sweepHeldImports(env())).released).toBe(1);
    expect(row(id).identifier_screen_ack_automated).toBe(1);
  });

  test("an import the importer held is scrub-needed in the queue", async () => {
    const id = seed({ status: "denied" });
    db.run("UPDATE publication_requests SET denied_reason = ? WHERE id = ?", [
      `${IMPORTER_HOLD_PREFIX} a recording header could not be scrubbed`,
      id,
    ]);
    const q = await held();
    expect(q.held.map((h) => [h.dataset_id, h.status, h.cause])).toEqual([
      [MIRROR, "denied", "scrub-needed"],
    ]);
  });

  test("BIDS validation: a blocked mirror is named by its reason until the tick releases it (ADR 0179)", async () => {
    const pending = seed({
      status: "blocked",
      blockReason: "bids_validation_pending",
      screen: null,
    });
    const failed = seed({
      dataset: "on000777",
      status: "blocked",
      blockReason: "bids_validation_failed",
      screen: null,
    });
    runs.on000777 = "failure";
    const before = await held();
    expect(Object.fromEntries(before.held.map((h) => [h.dataset_id, h.cause]))).toEqual({
      [MIRROR]: "bids-pending",
      on000777: "bids-failed",
    });
    // A mirror skips BIDS validation: the tick releases both, failed included, to the screen.
    const tally = await releaseBidsBlockedMirrors(env());
    expect(tally).toEqual({ checked: 2, unblocked: 2, errors: 0 });
    for (const id of [pending, failed]) {
      expect(row(id).status).toBe("requested");
      expect(row(id).held_cause).toBeNull();
    }
  });
});

describe("a read that failed is asked again, never a verdict", () => {
  test("a file list GitHub could not give: screen-missing, retried by the tick", async () => {
    trees.set(MIRROR, "fail");
    const id = seed();
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect(row(id)).toMatchObject({
      held_cause: "screen-missing",
      held_detail: "retry: file list unread",
    });
    // The next tick asks again, and this time the list reads.
    trees.delete(MIRROR);
    expect((await sweepHeldImports(env())).released).toBe(1);
    expect(row(id).identifier_screen_ack_automated).toBe(1);
  });

  test("a truncated file list is an answer: held, not retried", async () => {
    trees.set(MIRROR, "truncated");
    const id = seed();
    await releaseHeldImport(env(), MIRROR, "screen-callback");
    expect(row(id)).toMatchObject({ held_cause: "no-rule", held_detail: "tree_unreadable" });
    expect((await sweepHeldImports(env())).tried).toBe(0);
  });

  test("no GitHub credential is a release gate, retried", async () => {
    const id = seed();
    const noCredential = env(true, { GITHUB_ADMIN_PAT: undefined } as Partial<Bindings>);
    expect(await releaseHeldImport(noCredential, MIRROR, "screen-callback")).toBe(
      "acknowledgment-needed",
    );
    expect(row(id)).toMatchObject({
      held_cause: "release-gate",
      held_detail: "retry: no GitHub credential",
    });
  });

  test("an evaluation that throws is screen-missing, retried", async () => {
    const id = seed();
    const throwing = interceptingD1(d1, (sql) => {
      if (sql.includes("FROM datasets d LEFT JOIN import_jobs j")) throw new Error("D1 down");
    });
    expect(await releaseHeldImport(env(true, { DB: throwing }), MIRROR, "screen-callback")).toBe(
      "acknowledgment-needed",
    );
    expect(row(id)).toMatchObject({
      held_cause: "screen-missing",
      held_detail: "retry: evaluation failed",
    });
  });

  test("a request that moved between the read and the record is screen-missing, retried", async () => {
    const id = seed();
    // Another writer changes the stored screen after the evaluation read it, before the record.
    let moved = false;
    const moving = interceptingD1(d1, (sql) => {
      if (!moved && sql.includes("FROM datasets d LEFT JOIN import_jobs j")) {
        moved = true;
        db.run(
          "UPDATE publication_requests SET identifier_screen_report = identifier_screen_report || ' ' WHERE id = ?",
          [id],
        );
      }
    });
    expect(await releaseHeldImport(env(true, { DB: moving }), MIRROR, "screen-callback")).toBe(
      "acknowledgment-needed",
    );
    expect(row(id)).toMatchObject({
      identifier_screen_ack_at: null,
      held_cause: "screen-missing",
      held_detail: "retry: not recorded",
    });
    expect(ackRows()).toEqual({ n: 0 });
  });
});

describe("a re-screen leaves no stale cause", () => {
  test("the screen reset clears the cause, its detail and time, and keeps held_since", async () => {
    trees.set(MIRROR, [...PLAIN_TREE, "sub-01/eeg/sub-01_photo.jpg"]);
    const id = seed();
    await releaseHeldImport(env(), MIRROR, "sweep");
    expect(row(id).held_cause).toBe("photo-or-face");
    db.run(`UPDATE publication_requests SET ${RESET_SCREEN_COLUMNS_SQL} WHERE id = ?`, [id]);
    expect(row(id)).toMatchObject({ held_cause: null, held_detail: null, held_at: null });
    expect(row(id).held_since).not.toBeNull();
  });

  test("a stamp older than the screen is not read: the queue names the current screen", async () => {
    const id = seed({ screen: report(MIRROR, "clean", { formats: {}, edf: 4 }) });
    db.run(
      `UPDATE publication_requests SET held_cause = 'photo-or-face', held_detail = 'photo_file',
              held_at = datetime('now', '-1 hour') WHERE id = ?`,
      [id],
    );
    const q = await held();
    expect(q.held[0]?.cause).toBe("pending");
  });

  test("a release gate is release-gate with the outcome as its detail; a person's acknowledgment unstamped is release-gate", async () => {
    // The data check covers another commit: the release holds it.
    db.run("UPDATE import_jobs SET data_verified_commit = ?", [MOVED]);
    const id = seed({ screen: report(MIRROR, "clean", { formats: {}, edf: 4 }) });
    db.run("UPDATE import_jobs SET data_verified_commit = ? WHERE dataset_id = ?", [MOVED, MIRROR]);
    expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("data-moved");
    expect(row(id)).toMatchObject({ held_cause: "release-gate", held_detail: "data-moved" });
    // A person acknowledged a screen, and nothing has been stamped since it changed.
    db.run(`UPDATE publication_requests SET ${RESET_SCREEN_COLUMNS_SQL} WHERE id = ?`, [id]);
    const r = report(MIRROR, "not-screened");
    db.run(
      `UPDATE publication_requests SET identifier_screen_status = 'not-screened',
              identifier_screen_report = ?, identifier_screen_at = datetime('now'),
              identifier_screen_ack_by = ?, identifier_screen_ack_at = datetime('now'),
              identifier_screen_ack_reason = 'read by hand'
        WHERE id = ?`,
      [JSON.stringify(r), otherAdminId, id],
    );
    expect((await held()).held[0]).toMatchObject({ cause: "release-gate", acknowledged: true });
  });
});

describe("a batch acknowledgment releases a mirror at once", () => {
  test("the route records the administrator's acknowledgment, the release dispatches it, and the result says so", async () => {
    // A mirror the publication-queue measurement read (the batch's own rule needs that).
    const MEASURED = "on008081";
    const id = seed({ dataset: MEASURED });
    const res = await app.request(
      "/admin/publish/acknowledge-batch",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_KEY}`,
          "X-CLI-Version": "99.0.0",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          apply: true,
          expect: [
            {
              dataset_id: MEASURED,
              request_id: id,
              screen_state: "not-screened",
              screen_head: HEAD,
            },
          ],
        }),
      },
      env(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { outcome: string; release?: string }[] };
    expect(body.results.map((r) => [r.outcome, r.release])).toEqual([["acknowledged", "released"]]);
    // A person's act: never marked automated, and the run is that administrator's.
    expect(row(id).identifier_screen_ack_automated).toBe(0);
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]?.client_payload).toMatchObject({ dataset_id: MEASURED, request_id: id });
    expect(row(id).approval_requested_by).toBe(importerId);
  });
});

describe("only an OpenNeuro mirror is ever touched", () => {
  test("a non-mirror request is never acknowledged or stamped", async () => {
    const id = seed({ dataset: "nm000331", source: "upload" });
    expect(await releaseHeldImport(env(), "nm000331", "screen-callback")).toBe("not-mirror");
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(row(id).held_cause).toBeNull();
    // Even asked directly, the record refuses it.
    const recorded = await recordMirrorAcknowledgment(d1, {
      datasetId: "nm000331",
      row: candidate(id),
      clickerId: importerId,
      reason: "x",
      cause: "unread-format",
      details: {},
    });
    expect(recorded).toBe(false);
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(dispatches).toEqual([]);
  });

  test("the record's guard refuses a mirror id on a non-mirror request row", async () => {
    const id = seed({ dataset: "nm000331", source: "upload" });
    // A caller that names a mirror id but points at another request: the SQL guard is on the row.
    expect(
      await recordMirrorAcknowledgment(d1, {
        datasetId: MIRROR,
        row: candidate(id),
        clickerId: importerId,
        reason: "x",
        cause: "unread-format",
        details: {},
      }),
    ).toBe(false);
    expect(row(id).identifier_screen_ack_at).toBeNull();
  });

  test("outside production nothing is acknowledged", async () => {
    const id = seed();
    expect(await releaseHeldImport(env(false), MIRROR, "screen-callback")).toBe("non-production");
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(dispatches).toEqual([]);
  });
});

describe("the queue and the mail", () => {
  test("the held queue shows dates when the OpenNeuro snapshot supplies a license without credit", async () => {
    seedSnapshot();
    const id = seed({
      description: DESCRIPTION_NO_SOURCE,
      screen: report(MIRROR, "review", { kinds: { "edf-startdate": 4 }, formats: {}, edf: 4 }),
    });
    expect(await releaseHeldImport(env(), MIRROR, "screen-callback")).toBe("acknowledgment-needed");
    expect((await held()).held).toMatchObject([
      { request_id: id, cause: "dates", held_detail: "lineage_not_credited", acknowledged: false },
    ]);
    expect(row(id).identifier_screen_ack_at).toBeNull();
    expect(ackRows()).toEqual({ n: 0 });
  });

  test("GET /admin/imports/held lists cause, detail, hours held and hours since the snapshot", async () => {
    trees.set(MIRROR, [...PLAIN_TREE, "sub-01/eeg/sub-01_photo.jpg"]);
    const id = seed();
    db.run(
      "INSERT INTO openneuro_snapshot_times (source_id, tag, created_at, first_seen_at) VALUES ('ds003645', '2.0.2', ?, ?)",
      [
        new Date(Date.now() - 50 * 3_600_000).toISOString(),
        new Date(Date.now() - 49 * 3_600_000).toISOString(),
      ],
    );
    await releaseHeldImport(env(), MIRROR, "sweep");
    db.run(
      "UPDATE publication_requests SET held_since = datetime('now', '-30 hours') WHERE id = ?",
      [id],
    );
    const q = await held();
    expect(q.held).toHaveLength(1);
    const h = q.held[0];
    expect(h).toMatchObject({
      dataset_id: MIRROR,
      request_id: id,
      source_id: "ds003645",
      status: "requested",
      cause: "photo-or-face",
      held_detail: "photo_file",
      acknowledged: false,
      acknowledged_automatically: false,
      job_status: "complete",
      data_verified: true,
    });
    expect(h?.hours_held).toBeGreaterThanOrEqual(29.9);
    expect(h?.hours_held).toBeLessThan(30.2);
    expect(h?.hours_since_snapshot).toBeGreaterThanOrEqual(49.9);
    expect(h?.hours_since_snapshot).toBeLessThan(50.2);
  });

  test("a finalize killed between its request and its data check: failed, retried, and held by the release gate", async () => {
    // ADR 0156 seam: finalize requested publication, then died before it reported its data check.
    // The stuck sweep marks such a job `failed` with its generic words; recovery runs next.
    const id = seed({ screen: report(MIRROR, "clean", { formats: {}, edf: 2 }) });
    db.run(
      `UPDATE import_jobs SET status = 'failed', last_error = 'stuck > 6h (scheduled sweep)',
              data_verified_at = NULL, data_verified_commit = NULL, data_verified_keys = NULL,
              attempt_started_at = datetime('now', '-2 hours')
        WHERE dataset_id = ?`,
      [MIRROR],
    );
    expect(await runImportRecovery(env().DB, env(), MIRROR)).toBe("failed");
    const job = db
      .query("SELECT status, last_error, completed_at FROM import_jobs WHERE dataset_id = ?")
      .get(MIRROR) as { status: string; last_error: string; completed_at: string };
    expect(job.status).toBe("failed");
    expect(job.last_error).toBe(`stuck > 6h (scheduled sweep); ${DATA_UNVERIFIED_NOTE}`);
    // The retry lane's fast first retry takes it once its delay has passed.
    const later = Date.now() + FAST_FIRST_RETRY_DELAY_MS + 60_000;
    const sqlite = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
    const lane = db
      .query(FAST_FIRST_RETRY_QUERY)
      .all(sqlite(later), 10, sqlite(later - FAST_FIRST_RETRY_DELAY_MS)) as {
      dataset_id: string;
    }[];
    expect(lane.map((r) => r.dataset_id)).toEqual([MIRROR]);

    // The release does not take it, and says why; so does the held list.
    expect(await releaseHeldImport(env(), MIRROR, "sweep")).toBe("job-not-complete");
    expect(row(id)).toMatchObject({ held_cause: "release-gate", held_detail: "job-not-complete" });
    let h = (await held()).held;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({
      cause: "release-gate",
      held_detail: "job-not-complete",
      job_status: "failed",
      data_verified: false,
    });
    // A complete job whose attempt recorded no check is named the same way, even when the stamp
    // the release last wrote says something else.
    db.run("UPDATE import_jobs SET status = 'complete' WHERE dataset_id = ?", [MIRROR]);
    db.run(
      "UPDATE publication_requests SET held_cause = 'photo-or-face', held_detail = 'photo_file', held_at = datetime('now') WHERE id = ?",
      [id],
    );
    h = (await held()).held;
    expect(h[0]).toMatchObject({ cause: "release-gate", held_detail: "data-unverified" });
  });

  test("the admin mail says a mirror may be published automatically: production, no importer's hold, and a screen the rule covers", async () => {
    const id = seed();
    db.run("UPDATE publication_requests SET identifier_screen_emailed_at = NULL WHERE id = ?", [
      id,
    ]);
    expect(await notifyAdminsOfScreen(env(), id)).toBe("sent");
    expect(
      mail.sent.some((m) => m.html?.includes("This mirror may be published automatically")),
    ).toBe(true);
    expect(mail.sent.some((m) => m.html?.includes("see nemar admin import held"))).toBe(true);

    // Outside production the release does not run: never said.
    expect(await mirrorMayAutoPublish(env(false), MIRROR)).toBe(false);
    // The importer held this attempt: only a person publishes it, so never said.
    db.run(
      `INSERT INTO publication_requests (dataset_id, requested_by, status, denied_reason, requested_at)
       VALUES (?, ?, 'denied', ?, datetime('now'))`,
      [MIRROR, importerId, `${IMPORTER_HOLD_PREFIX} a header could not be scrubbed`],
    );
    mail = recordingBinding();
    db.run(
      "UPDATE publication_requests SET identifier_screen_emailed_at = NULL, identifier_screen_mail_claimed_at = NULL WHERE id = ?",
      [id],
    );
    expect(await notifyAdminsOfScreen(env(), id)).toBe("sent");
    expect(mail.sent.length).toBeGreaterThan(0);
    expect(mail.sent.some((m) => m.html?.includes("may be published automatically"))).toBe(false);

    // A screen the rule does not cover, or a deposit, is never said either.
    const freeText = report(MIRROR, "review", { kinds: { "local-user-path": 1 } });
    expect(
      screenEmailSection(MIRROR, "review", JSON.stringify(freeText), { mirrorMayAutoPublish: true })
        .next,
    ).not.toBe(MIRROR_AUTO_ACK_LINE);
    expect(
      screenEmailSection(MIRROR, "not-screened", JSON.stringify(report(MIRROR, "not-screened")))
        .next,
    ).not.toBe(MIRROR_AUTO_ACK_LINE);
  });
});
