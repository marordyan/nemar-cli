import { recordingBinding } from "./helpers/cloudflare-email";
/**
 * The server publishes a held OpenNeuro mirror import when its verdict arrives (ADR 0156, #2714).
 *
 * Real engine only: bun:sqlite behind realD1 with every migration applied, the real services
 * (`releaseHeldImport`, `sweepHeldImports`, `claimAndDispatchApproval`), the real identifier-screen
 * callback and the real `/admin/publish/:id/approve` through Hono's `app.request()`. GitHub is a
 * `Bun.serve()` stand-in for api.github.com (NEMAR_GITHUB_API_URL) that answers `main`'s head, a
 * comparison, the BIDS validation runs, and records every `repository_dispatch` by its event type.
 * Nothing reaches GitHub, EZID, S3 or a mail service.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { Server } from "bun";
import { Hono } from "hono";
import { APPROVAL_DISPATCH_TOKEN_HEADER } from "../../shared/contract/publication";
import { OPENNEURO_MIRROR_LAG_MARKER } from "../../shared/import-markers";
import { PUBLICATION_STEPS } from "../../shared/publication-steps";
import { keySetDigest } from "../../src/lib/content-recovery-report";
import { IMPORT_SCRUB_MARKER } from "../../src/lib/import-markers";
import { dataVerifiedPayload } from "../../src/lib/import-openneuro";
import { IMPORTER_HOLD_REASONS } from "../../src/lib/import-publication";
import { adminRoutes } from "../src/routes/admin";
import { REFUSAL_QUARANTINE_LIFTED_AUDIT_ACTION } from "../src/routes/callbacks/import-state";
import { datasetRoutes } from "../src/routes/datasets";
import webhooks from "../src/routes/webhooks";
import { signIdentifierScreenCallbackToken } from "../src/services/github";
import { sweepIdentifierScreens } from "../src/services/identifier-screen";
import { OPENNEURO_UPSTREAM_MARKER } from "../src/services/import-recovery";
import {
  BIDS_RELEASE_LIMIT,
  IMPORTER_HOLD_PREFIX,
  RELEASE_AUDIT_ACTION,
  RELEASE_SWEEP_LIMIT,
  RESCREEN_FAILED_AUDIT_ACTION,
  RESCREEN_MAX_FAILED_STARTS,
  dataCoversHead,
  importDataUnverified,
  redispatchLapsedRun,
  releaseBidsBlockedMirrors,
  releaseHeldImport,
  sweepHeldImports,
} from "../src/services/import-release";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { SCREENED_HEAD, cleanScreenReportBody, markScreen } from "./helpers/identifier-screen";

const SECRET = "import-release-secret";
const IMPORTER_KEY = "import-release-importer-key-0123456789abcdef0123456789";
const DATASET = "on000501";
const MOVED_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const VERIFIED = "1111111111111111111111111111111111111111";

interface Dispatch {
  event_type: string;
  client_payload: Record<string, unknown>;
}

let server: Server;
let dispatches: Dispatch[] = [];
let mainHead = SCREENED_HEAD;
let tagHead: string | undefined;
let tagUnreadable = false;
let tagRefStatuses: number[] = [];
/** The BIDS validation conclusion each repository's runs answer; `none` is no run. */
let runs: Record<string, "success" | "failure" | "running" | "none"> = {};
/** What `GET /compare/<a>...<b>` answers: the files it lists and its status. */
let compare: {
  status: string;
  files: { filename: string; patch?: string; previous_filename?: string }[];
  total_commits: number;
} | null = null;
let compareUnreadable = false;
/** An answer for a dispatch of this event type other than 204; the dispatch is recorded either way. */
let dispatchStatus: Record<string, number> = {};
/** What the GitHub stand-in was asked to dispatch and answered something other than 204 for. */
let refusedDispatches: string[] = [];
/** A text diff GitHub would show for a metadata change. */
const TEXT_PATCH = '@@ -1 +1 @@\n-{"pipeline_stage": "new"}\n+{"pipeline_stage": "validated"}';

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let importerId: number;
let ackAdminId: number;
let envOverrides: Partial<Bindings> = {};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (req.method === "POST" && p === "/repos/nemarDatasets/.github/dispatches") {
        const d = (await req.json()) as Dispatch;
        const status = dispatchStatus[d.event_type];
        if (status !== undefined) {
          refusedDispatches.push(d.event_type);
          return new Response('{"message":"refused"}', { status });
        }
        dispatches.push(d);
        return new Response(null, { status: 204 });
      }
      if (/^\/repos\/nemarDatasets\/[^/]+\/git\/ref\/heads\/main$/.test(p)) {
        return Response.json({ ref: "refs/heads/main", object: { sha: mainHead, type: "commit" } });
      }
      const repo = `/repos/nemarDatasets/${DATASET}`;
      if (p === `${repo}/commits/main`) {
        return Response.json({ sha: mainHead, commit: { tree: { sha: "release-tree" } } });
      }
      if (p === `${repo}/git/trees/release-tree`) {
        return Response.json({
          tree: [{ type: "blob", path: "dataset_description.json", sha: "description" }],
        });
      }
      if (p === `${repo}/git/blobs/description`) {
        return Response.json({
          encoding: "base64",
          content: btoa('{"Name":"A mirrored dataset","Version":"1.0.0"}'),
        });
      }
      if (req.method === "POST" && p === `${repo}/git/tags`) {
        return Response.json({ sha: "tag-object" });
      }
      if (req.method === "POST" && p === `${repo}/git/refs`) {
        tagRefStatuses.push(tagHead ? 422 : 201);
        if (tagHead) return new Response(null, { status: 422 });
        tagHead = mainHead;
        return new Response(null, { status: 201 });
      }
      if (p === `${repo}/commits/refs/tags/v1.0.0` && tagHead) {
        if (tagUnreadable) return new Response("denied", { status: 403 });
        return Response.json({ sha: tagHead });
      }
      if (/^\/repos\/nemarDatasets\/[^/]+\/compare\//.test(p)) {
        if (compareUnreadable) return new Response("denied", { status: 403 });
        if (!compare) return new Response("not found", { status: 404 });
        return Response.json(compare);
      }
      if (/\/contents\/\.github\/workflows\/bids-validation\.yml$/.test(p)) {
        return Response.json({ name: "bids-validation.yml" });
      }
      const runsOf =
        /^\/repos\/nemarDatasets\/([^/]+)\/actions\/workflows\/bids-validation\.yml\/runs$/.exec(p);
      if (runsOf) {
        // Red unless a case says otherwise. A mirror's ci_check does not read it (ADR 0179), so
        // the release must not either: a test that sees a mirror held on it has found a regression.
        const state = runs[runsOf[1] as string] ?? "failure";
        return Response.json({
          workflow_runs:
            state === "none"
              ? []
              : [
                  {
                    status: state === "running" ? "in_progress" : "completed",
                    conclusion: state === "running" ? null : state,
                    html_url: "x",
                  },
                ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${server.port}`;
});

// Refuse and record any HTTP request that misses the loopback stand-ins.
const realFetch = globalThis.fetch;
let offHost: string[] = [];
let mail = recordingBinding();
beforeAll(() => {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const host = new URL(req.url).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") {
      offHost.push(host);
      return Promise.resolve(new Response("refused by the test", { status: 503 }));
    }
    return realFetch(req);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

afterEach(() => {
  dispatchStatus = {};
  refusedDispatches = [];
  const left = offHost;
  offHost = [];
  mail = recordingBinding();
  expect(left).toEqual([]);
  dispatches = [];
  mainHead = SCREENED_HEAD;
  tagHead = undefined;
  tagUnreadable = false;
  tagRefStatuses = [];
  runs = {};
  compare = null;
  compareUnreadable = false;
  envOverrides = {};
});

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "production",
    GITHUB_ADMIN_PAT: "ghp_import_release_test",
    PRESCREEN_CALLBACK_SECRET: SECRET,
    API_BASE_URL: "https://api.test.nemar.org",
    EMAIL: mail.binding,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    ...envOverrides,
  } as Bindings;
}

async function seedUser(username: string, role: string, key?: string): Promise<number> {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES (?, ?, 'x', 'approved', ?, 1)`,
    [username, `${username}@example.org`, role],
  );
  const id = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username)?.id as number;
  if (key) {
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      id,
      await hashApiKey(key),
      key.slice(0, 8),
    );
  }
  return id;
}

interface Seed {
  dataset?: string;
  status?: string;
  jobStatus?: string;
  verified?: string | null;
  screen?: string | null;
  screenHead?: string;
  blockReason?: string;
}

/** A mirror import as finalize leaves it now: the job complete, its data check, a request. */
function seed(s: Seed = {}): number {
  const id = s.dataset ?? DATASET;
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox,
                           github_repo, source)
     VALUES (?, 'A mirrored dataset', ?, 'active', 'private', 0, ?, 'openneuro')`,
    [id, importerId, `nemarDatasets/${id}`],
  );
  db.run(
    `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, attempt_started_at,
                              data_verified_at, data_verified_commit, data_verified_keys)
     VALUES (?, 'openneuro', ?, 'finalize', ?, datetime('now', '-1 hour'), datetime('now'), ?, 3)`,
    [
      id,
      `ds${id.slice(2)}`,
      s.jobStatus ?? "complete",
      s.verified === undefined ? SCREENED_HEAD : s.verified,
    ],
  );
  db.run(
    `INSERT INTO publication_requests (dataset_id, requested_by, status, block_reason, requested_at,
                                       updated_at)
     VALUES (?, ?, ?, ?, datetime('now', '-30 minutes'), datetime('now', '-30 minutes'))`,
    [id, importerId, s.status ?? "requested", s.blockReason ?? null],
  );
  const requestId = db
    .query<{ id: number }, []>("SELECT MAX(id) AS id FROM publication_requests")
    .get()?.id as number;
  if (s.screen !== null) {
    markScreen(db, requestId, id, {
      status: s.screen ?? "clean",
      head: s.screenHead ?? SCREENED_HEAD,
    });
  }
  return requestId;
}

const approvals = () => dispatches.filter((d) => d.event_type === "approve-publication");
const screens = () => dispatches.filter((d) => d.event_type === "run-identifier-screen");
const request = (id: number) =>
  db
    .query(
      "SELECT status, approval_requested_by, approval_dispatched_at, approved_by, identifier_screen_status FROM publication_requests WHERE id = ?",
    )
    .get(id) as {
    status: string;
    approval_requested_by: number | null;
    approval_dispatched_at: string | null;
    approved_by: number | null;
    identifier_screen_status: string | null;
  };

/** The audit row the server's release writes when it dispatches a request's run. */
function serverStarted(requestId: number, datasetId = DATASET): void {
  db.run(
    "INSERT INTO audit_log (action, resource_type, resource_id, details) VALUES (?, 'dataset', ?, ?)",
    [RELEASE_AUDIT_ACTION, datasetId, JSON.stringify({ request_id: requestId, trigger: "sweep" })],
  );
}

beforeEach(async () => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  app.route("/webhooks", webhooks);
  importerId = await seedUser("nemaradmin", "admin", IMPORTER_KEY);
  ackAdminId = await seedUser("reviewer", "admin");
});

describe("a public release tag snapshots the import check", () => {
  function resumeAtTag(jobStatus = "complete") {
    const id = seed({ status: "approving", jobStatus, verified: VERIFIED });
    db.run("UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?", [DATASET]);
    db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
      JSON.stringify(PUBLICATION_STEPS.filter((step) => step !== "create_tag")),
      id,
    ]);
    db.run("UPDATE import_jobs SET data_verified_at = '2026-12-01 00:00:00' WHERE dataset_id = ?", [
      DATASET,
    ]);
    compare = {
      status: "ahead",
      total_commits: 1,
      files: [{ filename: "dataset_description.json", patch: TEXT_PATCH }],
    };
    app.route("/datasets", datasetRoutes);
  }

  const approveTag = () =>
    app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ resume: true }),
      },
      env(),
    );
  const publicAvailability = async () => {
    const res = await app.request(`/datasets/${DATASET}`, {}, env());
    expect(res.status).toBe(200);
    return ((await res.json()) as { dataset: { availability?: unknown } }).dataset.availability;
  };
  const stored = () => db.query("SELECT * FROM dataset_availability_published").all();

  test("a new attempt and its different check leave the released figure in the record", async () => {
    resumeAtTag();
    expect(await publicAvailability()).toBeUndefined();
    const approved = await approveTag();
    expect(approved.status).toBe(200);
    expect(tagHead).toBe(mainHead);
    const expected = {
      keys_present_share: 1,
      keys_missing: 0,
      keys_total: 3,
      measured_at: "2026-12-01T00:00:00Z",
      source: "import_check",
    };
    expect(await publicAvailability()).toEqual(expected);

    envOverrides.NEMAR_WEBHOOK_TOKEN = SECRET;
    const state = (body: unknown) =>
      app.request(
        "/webhooks/import-state",
        {
          method: "POST",
          headers: { "X-Webhook-Token": SECRET, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        env(),
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
    const sourceId = `ds${DATASET.slice(2)}`;
    expect(
      (
        await state({
          dataset_id: DATASET,
          source: "openneuro",
          source_id: sourceId,
          stage: "prepare",
          status: "preparing",
        })
      ).status,
    ).toBe(200);
    expect(
      db.query("SELECT data_verified_at FROM import_jobs WHERE dataset_id = ?").get(DATASET),
    ).toEqual({ data_verified_at: null });
    expect(await publicAvailability()).toEqual(expected);
    expect(
      (await state(dataVerifiedPayload(sourceId, DATASET, { commit: MOVED_HEAD, keys: 11 })))
        .status,
    ).toBe(200);
    expect(await publicAvailability()).toEqual(expected);
  });

  test.each(["failed", "quarantined"])("a %s attempt never replaces the figure", async (status) => {
    resumeAtTag(status);
    db.run(
      `INSERT INTO dataset_availability_published
         (dataset_id, keys_present, keys_total, measured_at, source, version, updated_at)
       VALUES (?, 1, 3, '2026-11-30 00:00:00', 'import_check', 'v0.9.0', '2026-11-30 00:00:00')`,
      [DATASET],
    );
    const before = await publicAvailability();
    expect(before).toMatchObject({ keys_total: 3, keys_missing: 2 });
    expect((await approveTag()).status).toBe(200);
    expect(await publicAvailability()).toEqual(before);
  });

  test("a recorded commit without a measurement timestamp writes nothing at release", async () => {
    resumeAtTag();
    db.run("UPDATE import_jobs SET data_verified_at = NULL WHERE dataset_id = ?", [DATASET]);
    expect((await approveTag()).status).toBe(200);
    expect(stored()).toEqual([]);
  });

  test("an existing tag with a different data tree does not use the new check", async () => {
    resumeAtTag();
    tagHead = MOVED_HEAD;
    compare = { status: "ahead", total_commits: 1, files: [{ filename: "data.edf" }] };
    expect((await approveTag()).status).toBe(200);
    expect(stored()).toEqual([]);
  });

  test("an unreadable tag comparison leaves the release step retryable", async () => {
    resumeAtTag();
    compareUnreadable = true;
    const first = await approveTag();
    expect(first.status).toBe(500);
    expect(await first.json()).toMatchObject({ step: "create_tag" });
    expect(stored()).toEqual([]);
    expect(tagHead).toBe(mainHead);

    compareUnreadable = false;
    expect((await approveTag()).status).toBe(200);
    expect(stored()).toEqual([expect.objectContaining({ version: "v1.0.0", keys_total: 3 })]);
  });

  test("a failed snapshot tag read reports that the tag was created and allows a retry", async () => {
    resumeAtTag();
    db.exec(`
      CREATE TABLE availability_writes (version TEXT NOT NULL);
      CREATE TRIGGER count_availability_insert AFTER INSERT ON dataset_availability_published
      BEGIN INSERT INTO availability_writes VALUES (NEW.version); END;
      CREATE TRIGGER count_availability_update AFTER UPDATE ON dataset_availability_published
      BEGIN INSERT INTO availability_writes VALUES (NEW.version); END;
    `);
    const writes = () => db.query("SELECT version FROM availability_writes").all();
    tagUnreadable = true;
    const first = await approveTag();
    const error =
      "Tag created; availability snapshot failed: Could not read v1.0.0 for availability: github_unreadable";
    expect(first.status).toBe(500);
    const failure = await first.json();
    expect(failure).toMatchObject({ error, step: "create_tag" });
    expect(failure.steps_completed).not.toContain("create_tag");
    expect(db.query("SELECT last_error FROM publication_requests").get()).toEqual({
      last_error: error,
    });
    expect(stored()).toEqual([]);
    expect(writes()).toEqual([]);
    expect(tagHead).toBe(mainHead);
    expect(tagRefStatuses).toEqual([201]);

    tagUnreadable = false;
    expect((await approveTag()).status).toBe(200);
    expect(tagRefStatuses).toEqual([201, 422]);
    expect(
      db
        .query(
          `SELECT status, EXISTS(SELECT 1 FROM json_each(steps_completed) WHERE value = 'create_tag')
             AS tag_completed FROM publication_requests`,
        )
        .get(),
    ).toEqual({ status: "published", tag_completed: 1 });
    expect(writes()).toEqual([{ version: "v1.0.0" }]);
    expect(stored()).toEqual([expect.objectContaining({ version: "v1.0.0", keys_total: 3 })]);
  });

  test("retrying a tag preserves a newer recovery measurement for it", async () => {
    resumeAtTag();
    tagHead = mainHead;
    db.run(
      `INSERT INTO dataset_availability_published
         (dataset_id, keys_present, keys_total, measured_at, source, version, updated_at)
       VALUES (?, 2, 3, '2026-12-02 00:00:00', 'content_recovery', 'v1.0.0', '2026-12-02 00:00:00')`,
      [DATASET],
    );
    const before = stored();
    expect((await approveTag()).status).toBe(200);
    expect(stored()).toEqual(before);
  });
});

describe("a held mirror import is released through the approve-dispatch path", () => {
  test("a clean screen releases by dispatch, once, attributed to the importer", async () => {
    const id = seed();
    expect(await releaseHeldImport(env(), DATASET, "screen-callback")).toBe("released");
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]?.client_payload).toMatchObject({
      dataset_id: DATASET,
      request_id: id,
      resume: false,
      environment: "production",
    });
    expect(request(id).approval_requested_by).toBe(importerId);
    const audit = db
      .query("SELECT details FROM audit_log WHERE action = ?")
      .get(RELEASE_AUDIT_ACTION) as { details: string };
    expect(JSON.parse(audit.details)).toMatchObject({ request_id: id, trigger: "screen-callback" });
    // A second trigger finds the lease live: no second dispatch.
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("in-flight");
    expect(approvals()).toHaveLength(1);
  });

  test("acquisition dates only is clear, and releases", async () => {
    seed({ screen: "dates-only" });
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("released");
    expect(approvals()).toHaveLength(1);
  });

  test("a screen that needs a person is not released without an acknowledgment", async () => {
    seed({ screen: "review" });
    expect(await releaseHeldImport(env(), DATASET, "screen-callback")).toBe(
      "acknowledgment-needed",
    );
    expect(dispatches).toEqual([]);
  });

  test("an acknowledged screen releases, attributed to the administrator who acknowledged", async () => {
    const id = seed({ screen: "not-screened" });
    db.run(
      `UPDATE publication_requests SET identifier_screen_ack_by = ?, identifier_screen_ack_at = datetime('now'),
              identifier_screen_ack_reason = 'byte-identical to the public upstream snapshot' WHERE id = ?`,
      [ackAdminId, id],
    );
    expect(await releaseHeldImport(env(), DATASET, "acknowledgment")).toBe("released");
    expect(approvals()).toHaveLength(1);
    // The orchestrator honors an acknowledgment only for its recorder, so the run is the reviewer's.
    expect(request(id).approval_requested_by).toBe(ackAdminId);
  });

  test("direct identifiers, a running screen and a blocked request are never released", async () => {
    seed({ screen: "direct-identifiers" });
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("screen-blocks");
    db.run("UPDATE publication_requests SET identifier_screen_status = 'pending'");
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("screen-pending");
    db.run(
      "UPDATE publication_requests SET identifier_screen_status = 'clean', status = 'blocked'",
    );
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("not-requested");
    expect(dispatches).toEqual([]);
  });

  test("an importer account that is no longer an active administrator is not released under", async () => {
    seed();
    db.run("UPDATE users SET role = 'member' WHERE id = ?", [importerId]);
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("clicker-not-admin");
    expect(dispatches).toEqual([]);
  });
});

describe("exactly once", () => {
  test("two triggers racing on one request give one dispatch", async () => {
    seed();
    const outcomes = await Promise.all([
      releaseHeldImport(env(), DATASET, "screen-callback"),
      releaseHeldImport(env(), DATASET, "sweep"),
    ]);
    expect(outcomes.filter((o) => o === "released")).toHaveLength(1);
    expect(approvals()).toHaveLength(1);
    // The loser found the run claimed: in flight, never a refused dispatch or a release gate.
    expect(outcomes.sort()).toEqual(["in-flight", "released"]);
    const held = db.query("SELECT held_cause FROM publication_requests").get() as {
      held_cause: string | null;
    };
    expect(held.held_cause).not.toBe("release-gate");
  });

  test("the callback, the sweep and an administrator's own /approve give one dispatch and one approval", async () => {
    const id = seed();
    const approve = app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env(),
    );
    const [callback, , answer] = await Promise.all([
      releaseHeldImport(env(), DATASET, "screen-callback"),
      sweepHeldImports(env()),
      approve,
    ]);
    // The administrator's call is their own act: it marks the request and takes over any claim a
    // release made. A mirror's ci_check passes (ADR 0179); the run stops at s3_public_read, which
    // has no bucket here, after the mark.
    expect(answer.status).toBe(500);
    expect(((await answer.json()) as { step: string }).step).toBe("s3_public_read");
    const r = request(id);
    expect(r.approved_by).toBe(importerId);
    expect(r.status).toBe("approving");
    // No claim is left on the request, whichever came first: the approval cleared it.
    expect(r.approval_requested_by).toBeNull();
    expect(r.approval_dispatched_at).toBeNull();
    // At most one executor run was dispatched, and when one was, its first call is refused: the
    // token names a claim the administrator's approval took over.
    expect(approvals().length).toBeLessThanOrEqual(1);
    const dispatched = approvals()[0];
    if (dispatched) {
      expect(callback === "released" || callback === "in-flight").toBe(true);
      const executor = await app.request(
        `/admin/publish/${DATASET}/approve`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${IMPORTER_KEY}`,
            "Content-Type": "application/json",
            [APPROVAL_DISPATCH_TOKEN_HEADER]: String(dispatched.client_payload.dispatch_token),
          },
          body: JSON.stringify({ resume: true, request_id: id }),
        },
        env(),
      );
      expect(executor.status).toBe(409);
      expect(((await executor.json()) as { error: string }).error).toBe("dispatch_superseded");
    } else {
      // The approval marked the request first: no release could claim it.
      expect(["not-requested", "in-flight"]).toContain(callback);
    }
  });

  test("a lapsed, errored run left approving is re-dispatched once, and resumes", async () => {
    const id = seed({ status: "approving" });
    serverStarted(id);
    db.run(
      `UPDATE publication_requests
          SET approved_by = ?, last_error = 'Step update_metadata failed: GitHub 502',
              steps_completed = '["ci_check","enrichment_check","s3_public_read","repo_public"]',
              updated_at = datetime('now', '-40 minutes'),
              approval_requested_by = ?, approval_dispatched_at = datetime('now', '-40 minutes')
        WHERE id = ?`,
      [importerId, importerId, id],
    );
    const first = await sweepHeldImports(env());
    expect(first.redispatched).toBe(1);
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]?.client_payload).toMatchObject({ request_id: id, resume: true });
    // The new run lapses on an error too: it is not re-dispatched a second time.
    db.run(
      `UPDATE publication_requests SET last_error = 'again', updated_at = datetime('now', '-40 minutes'),
              approval_dispatched_at = datetime('now', '-40 minutes') WHERE id = ?`,
      [id],
    );
    const second = await sweepHeldImports(env());
    expect(second.redispatched).toBe(0);
    expect(approvals()).toHaveLength(1);
  });
});

describe("re-dispatch is claimed first, and only for runs the server started", () => {
  const lapse = (id: number) =>
    db.run(
      `UPDATE publication_requests
          SET approved_by = ?, last_error = 'Step update_metadata failed: GitHub 502',
              steps_completed = '["ci_check","enrichment_check","s3_public_read","repo_public"]',
              updated_at = datetime('now', '-40 minutes'),
              approval_requested_by = ?, approval_dispatched_at = datetime('now', '-40 minutes')
        WHERE id = ?`,
      [importerId, importerId, id],
    );

  test("a run a person started is theirs to resume: never re-dispatched", async () => {
    const id = seed({ status: "approving" });
    lapse(id);
    expect(await redispatchLapsedRun(env(), DATASET)).toBe("not-server-started");
    expect((await sweepHeldImports(env())).redispatched).toBe(0);
    expect(dispatches).toEqual([]);
  });

  test("an unconfirmed dispatch still spends the one re-dispatch", async () => {
    const id = seed({ status: "approving" });
    serverStarted(id);
    lapse(id);
    dispatchStatus["approve-publication"] = 502;
    expect(await redispatchLapsedRun(env(), DATASET)).toBe("dispatch-dispatch_unconfirmed");
    expect(refusedDispatches).toEqual(["approve-publication"]);
    // The lease lapses, the run never started: the claim was made before the dispatch, so no
    // later tick dispatches again.
    lapse(id);
    dispatchStatus = {};
    expect(await redispatchLapsedRun(env(), DATASET)).toBe("redispatch-spent");
    expect(approvals()).toEqual([]);
  });
});

describe("the job and its data", () => {
  test("a job still finalizing is not eligible", async () => {
    seed({ jobStatus: "finalizing" });
    expect(await releaseHeldImport(env(), DATASET, "screen-callback")).toBe("job-not-complete");
    expect(dispatches).toEqual([]);
  });

  test("no data check means no release", async () => {
    seed({ verified: null });
    expect(await releaseHeldImport(env(), DATASET, "screen-callback")).toBe("data-unverified");
    expect(dispatches).toEqual([]);
  });

  test("a check of another commit than the screened one means no release, unless only NEMAR's own files moved", async () => {
    seed({ verified: VERIFIED });
    // A commit after the check that touched a recording: the check says nothing about it.
    compare = {
      status: "ahead",
      total_commits: 2,
      files: [
        { filename: ".github/workflows/bids-validation.yml", patch: TEXT_PATCH },
        { filename: "sub-01/eeg/x.edf", patch: TEXT_PATCH },
      ],
    };
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("data-moved");
    // Diverged history, or a comparison GitHub would not give: no release either.
    compare = {
      status: "diverged",
      total_commits: 1,
      files: [{ filename: ".nemar/metadata.json", patch: TEXT_PATCH }],
    };
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("data-moved");
    compare = null;
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("data-moved");
    expect(dispatches).toEqual([]);
    // Only the CI workflows and enrichment moved: the check holds for the screened commit.
    compare = {
      status: "ahead",
      total_commits: 2,
      files: [
        { filename: ".github/workflows/bids-validation.yml", patch: TEXT_PATCH },
        { filename: ".nemar/metadata.json", patch: TEXT_PATCH },
        { filename: ".bidsignore", patch: "@@ -0,0 +1 @@\n+.nemar/" },
      ],
    };
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("released");
  });

  test("a participants table, an annexed file or a change GitHub shows no diff for is not NEMAR's own", async () => {
    const covers = async (file: { filename: string; patch?: string }) => {
      compare = { status: "ahead", total_commits: 1, files: [file] };
      return dataCoversHead(env(), DATASET, VERIFIED, SCREENED_HEAD);
    };
    // The control: a text change to enrichment's metadata is covered.
    expect(await covers({ filename: ".nemar/metadata.json", patch: TEXT_PATCH })).toBe(true);
    // A table the dataset's own data may carry.
    expect(await covers({ filename: "participants.tsv", patch: TEXT_PATCH })).toBe(false);
    // An annexed symlink, even under a path NEMAR writes.
    expect(
      await covers({
        filename: ".nemar/derived.bin",
        patch:
          "@@ -0,0 +1 @@\n+../.git/annex/objects/Xk/Fq/SHA256E-s10--abc.bin/SHA256E-s10--abc.bin",
      }),
    ).toBe(false);
    // An unlocked annex pointer, or a key named outright.
    expect(
      await covers({ filename: ".nemar/x", patch: "@@ -0,0 +1 @@\n+/annex/objects/SHA256E-s5--d" }),
    ).toBe(false);
    expect(await covers({ filename: ".nemar/x", patch: "@@ -1 +1 @@\n+MD5E-s12--0f" })).toBe(false);
    // No diff to read: binary, too large, or a pure rename.
    expect(await covers({ filename: ".nemar/metadata.json" })).toBe(false);
  });

  test("the privacy ledger is not enrichment's", async () => {
    compare = {
      status: "ahead",
      total_commits: 1,
      files: [{ filename: ".nemar/corrections.jsonl", patch: TEXT_PATCH }],
    };
    expect(await dataCoversHead(env(), DATASET, VERIFIED, SCREENED_HEAD)).toBe(false);
  });
});

describe("the screen", () => {
  test("a stale screen is re-run once, and a clean callback on the new head releases", async () => {
    const id = seed();
    mainHead = MOVED_HEAD;
    // The release is checked against the re-run's head, which moved only by NEMAR's own files.
    compare = {
      status: "ahead",
      total_commits: 1,
      files: [{ filename: ".nemar/metadata.json", patch: TEXT_PATCH }],
    };
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreened");
    expect(screens()).toHaveLength(1);
    expect(approvals()).toEqual([]);
    expect(request(id).identifier_screen_status).toBe("pending");
    // A second trigger before the callback waits for it, and never starts a second re-run.
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("screen-pending");

    // The re-run reports clean on the new head, through the real callback.
    const nonce = (
      db
        .query("SELECT identifier_screen_nonce AS n FROM publication_requests WHERE id = ?")
        .get(id) as { n: string }
    ).n;
    const token = await signIdentifierScreenCallbackToken(
      { datasetId: DATASET, requestId: id, nonce },
      SECRET,
    );
    const res = await app.request(
      "/webhooks/identifier-screen-result",
      {
        method: "POST",
        headers: { "X-Webhook-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({
          dataset_id: DATASET,
          request_id: id,
          report: cleanScreenReportBody(DATASET, MOVED_HEAD),
        }),
      },
      env(),
    );
    expect(res.status).toBe(200);
    expect(approvals()).toHaveLength(1);
    expect(screens()).toHaveLength(1);
  });

  test("a second stale verdict stays held: one re-run per request, never a loop", async () => {
    seed();
    mainHead = MOVED_HEAD;
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreened");
    // The re-run read a head that has moved on again.
    db.run("UPDATE publication_requests SET identifier_screen_status = 'clean'");
    markScreen(
      db,
      db.query<{ id: number }, []>("SELECT id FROM publication_requests").get()?.id as number,
      DATASET,
      {
        head: MOVED_HEAD,
      },
    );
    mainHead = "2222222222222222222222222222222222222222";
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreen-spent");
    expect(screens()).toHaveLength(1);
    expect(approvals()).toEqual([]);
  });

  test("a screen that did not report is re-run once", async () => {
    // The watchdog's mark: no scan, only the state (the report is the Worker's own).
    seed({ screen: null });
    db.run("UPDATE publication_requests SET identifier_screen_status = 'unreported'");
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreened");
    db.run("UPDATE publication_requests SET identifier_screen_status = 'error'");
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreen-spent");
    expect(screens()).toHaveLength(1);
  });
});

describe("BIDS validation: an OpenNeuro mirror skips it (ADR 0179)", () => {
  const BIDS_BLOCKS = [
    ["bids_validation_failed", "failure"],
    ["bids_validation_pending", "none"],
    ["bids_validation_in_progress", "running"],
  ] as const;

  for (const [reason, state] of BIDS_BLOCKS) {
    test(`a mirror request blocked as ${reason} is released to the screen; its run (${state}) is not read`, async () => {
      const id = seed({ status: "blocked", blockReason: reason, screen: null });
      runs[DATASET] = state;
      const tally = await releaseBidsBlockedMirrors(env());
      expect(tally).toEqual({ checked: 1, unblocked: 1, errors: 0 });
      const r = db
        .query("SELECT status, block_reason FROM publication_requests WHERE id = ?")
        .get(id) as { status: string; block_reason: string | null };
      expect(r).toEqual({ status: "requested", block_reason: null });
      // An unblock starts the screen, as it always has; nothing is approved yet.
      expect(screens()).toHaveLength(1);
      expect(approvals()).toEqual([]);
    });
  }

  test("no GitHub token: a mirror is released all the same", async () => {
    const id = seed({ status: "blocked", blockReason: "bids_validation_failed", screen: null });
    envOverrides = { GITHUB_ADMIN_PAT: undefined };
    const tally = await releaseBidsBlockedMirrors(env());
    expect(tally.unblocked).toBe(1);
    expect(request(id).status).toBe("requested");
  });

  test("an anonymous mirror request still meets the blind check: no token, no release", async () => {
    const id = seed({ status: "blocked", blockReason: "bids_validation_failed", screen: null });
    db.run("UPDATE publication_requests SET anonymous = 1 WHERE id = ?", [id]);
    envOverrides = { GITHUB_ADMIN_PAT: undefined };
    const tally = await releaseBidsBlockedMirrors(env());
    expect(tally).toEqual({ checked: 1, unblocked: 0, errors: 0 });
    expect(request(id).status).toBe("blocked");
  });

  test("an `on` row whose source is not OpenNeuro is not a mirror: its block stands", async () => {
    const id = seed({ status: "blocked", blockReason: "bids_validation_failed", screen: null });
    db.run("UPDATE datasets SET source = NULL WHERE dataset_id = ?", [DATASET]);
    const tally = await releaseBidsBlockedMirrors(env());
    expect(tally).toEqual({ checked: 1, unblocked: 0, errors: 0 });
    expect(request(id).status).toBe("blocked");
    expect(screens()).toEqual([]);
  });

  test("the release sweep runs it first: a blocked mirror is back to requested after one tick", async () => {
    const id = seed({ status: "blocked", blockReason: "bids_validation_failed", screen: null });
    const result = await sweepHeldImports(env());
    expect(result.bids).toEqual({ checked: 1, unblocked: 1, errors: 0 });
    expect(request(id).status).toBe("requested");
  });

  test("the approval's ci_check passes a mirror whose BIDS validation is failing", async () => {
    // `runs` answers `failure` for this mirror (the stand-in's default). The approval is past
    // ci_check when it is recorded as completed, whatever a later step does with the stand-in.
    const id = seed();
    runs[DATASET] = "failure";
    const res = await app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env(),
    );
    const body = (await res.json()) as { step?: string; error?: string };
    expect(body.step).not.toBe("ci_check");
    const steps = db
      .query("SELECT steps_completed FROM publication_requests WHERE id = ?")
      .get(id) as { steps_completed: string | null };
    expect(JSON.parse(steps.steps_completed ?? "[]")).toContain("ci_check");
  });

  test("control: the same approval of a row that is not an OpenNeuro import stops at ci_check", async () => {
    const id = seed();
    db.run("UPDATE datasets SET source = NULL WHERE dataset_id = ?", [DATASET]);
    // Not an import, so the owner-name rule applies too: the importer gets a name to pass it.
    db.run("UPDATE users SET given_name = 'Ada', family_name = 'Lovelace' WHERE id = ?", [
      importerId,
    ]);
    runs[DATASET] = "failure";
    const res = await app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env(),
    );
    const body = (await res.json()) as { step?: string; error?: string };
    expect(res.status).toBe(422);
    expect(body.step).toBe("ci_check");
    expect(body.error).toContain("BIDS validation is failing");
    expect(request(id).status).toBe("approving");
  });
});

describe("the BIDS release rotates", () => {
  test("21 blocked mirror requests: the 21st is released on the next run", async () => {
    // Oldest `updated_at` first: the 21st is the newest, outside the first run's window.
    const ids: string[] = [];
    for (let n = 1; n <= BIDS_RELEASE_LIMIT + 1; n++) {
      const ds = `on0006${String(n).padStart(2, "0")}`;
      seed({
        dataset: ds,
        status: "blocked",
        blockReason: "bids_validation_failed",
        screen: null,
      });
      db.run(
        "UPDATE publication_requests SET updated_at = datetime('now', ?) WHERE dataset_id = ?",
        [`-${100 - n} minutes`, ds],
      );
      ids.push(ds);
    }
    const last = ids.at(-1) as string;
    const first = await releaseBidsBlockedMirrors(env());
    expect(first).toMatchObject({ checked: BIDS_RELEASE_LIMIT, unblocked: BIDS_RELEASE_LIMIT });
    const statusOf = (ds: string) =>
      (
        db.query("SELECT status FROM publication_requests WHERE dataset_id = ?").get(ds) as {
          status: string;
        }
      ).status;
    expect(statusOf(last)).toBe("blocked");
    const second = await releaseBidsBlockedMirrors(env());
    expect(second).toMatchObject({ checked: 1, unblocked: 1 });
    const r = db
      .query("SELECT status, auto_release_tried_at FROM publication_requests WHERE dataset_id = ?")
      .get(last) as { status: string; auto_release_tried_at: string | null };
    // Released to the screen, and first in the release half's window.
    expect(r).toEqual({ status: "requested", auto_release_tried_at: null });
  });
});

describe("what is never touched", () => {
  test("a dataset that is not an OpenNeuro mirror", async () => {
    seed({ dataset: "nm000501" });
    expect(await releaseHeldImport(env(), "nm000501", "screen-callback")).toBe("not-mirror");
    const tally = await sweepHeldImports(env());
    expect(tally.tried).toBe(0);
    expect(dispatches).toEqual([]);
  });

  test("outside production every trigger does nothing", async () => {
    seed();
    for (const ENVIRONMENT of ["development", "staging", "test"]) {
      envOverrides = { ENVIRONMENT };
      expect(await releaseHeldImport(env(), DATASET, "screen-callback")).toBe("non-production");
      expect((await sweepHeldImports(env())).skipped).toBe(true);
      expect((await releaseBidsBlockedMirrors(env())).checked).toBe(0);
    }
    expect(dispatches).toEqual([]);
  });
});

describe("the approval's data gate", () => {
  test("an administrator's approval of a mirror without verified data is refused as data_unverified", async () => {
    const id = seed({ verified: null });
    const res = await app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("data_unverified");
    expect(body.error).toContain("was not verified");
    // Refused before anything was marked.
    expect(request(id).status).toBe("requested");
    expect(request(id).approved_by).toBeNull();
  });

  test("a job whose attempt predates the data check keeps today's manual approval", async () => {
    const id = seed({ verified: null });
    db.run("UPDATE import_jobs SET attempt_started_at = NULL");
    const res = await app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env(),
    );
    // Past the data gate: marked, then stopped at a later step by the stand-in.
    expect(res.status).not.toBe(409);
    expect(request(id).approved_by).toBe(importerId);
  });

  describe("a check that found keys missing (ADR 0164)", () => {
    const MISSING = [
      "SHA256E-s200--bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.edf",
      "SHA256E-s300--cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.edf",
    ];
    /** The whole tree's keys: three the bucket backs (`seed` records 3 present) and `MISSING`. */
    const TREE = [
      ...MISSING,
      "SHA256E-s1--1111111111111111111111111111111111111111111111111111111111111111.edf",
      "SHA256E-s2--2222222222222222222222222222222222222222222222222222222222222222.edf",
      "SHA256E-s3--3333333333333333333333333333333333333333333333333333333333333333.edf",
    ];
    /** Finalize recorded its check with `MISSING` not backed: 3 keys present, 2 missing. */
    function partial(dataset = DATASET): void {
      db.run(
        "UPDATE import_jobs SET data_keys_missing = ?, data_missing_digest = ?, data_tree_digest = ? WHERE dataset_id = ?",
        [MISSING.length, keySetDigest(MISSING), keySetDigest(TREE), dataset],
      );
    }
    /** An applied recovery run's report for `dataset`, of the keys it found unrecoverable. */
    function recovered(unrecoverable: string[], dataset = DATASET, tree = TREE): void {
      db.run(
        `INSERT INTO content_recovery_reports (dataset_id, missing, recovered, unrecoverable, failed,
                                               unrecoverable_bytes, unrecoverable_digest,
                                               tree_keys, tree_digest)
         VALUES (?, ?, 0, ?, 0, 500, ?, ?, ?)
         ON CONFLICT(dataset_id) DO UPDATE SET
           unrecoverable = excluded.unrecoverable,
           unrecoverable_digest = excluded.unrecoverable_digest,
           tree_keys = excluded.tree_keys, tree_digest = excluded.tree_digest`,
        [
          dataset,
          unrecoverable.length,
          unrecoverable.length,
          keySetDigest(unrecoverable),
          tree.length,
          keySetDigest(tree),
        ],
      );
    }
    const approve = (dataset = DATASET) =>
      app.request(
        `/admin/publish/${dataset}/approve`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
        env(),
      );
    async function expectRefused(res: Response, id: number): Promise<void> {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("data_unverified");
      expect(request(id).status).toBe("requested");
      expect(request(id).approved_by).toBeNull();
    }

    test("a mirror whose recovery reported exactly those keys is not refused as data_unverified", async () => {
      const id = seed();
      partial();
      recovered([...MISSING].reverse());
      const res = await approve();
      // Past the data gate: marked, then stopped at a later step by the stand-in.
      expect(res.status).not.toBe(409);
      expect(request(id).approved_by).toBe(importerId);
      expect(await importDataUnverified(realD1(db), DATASET)).toBe(false);
    });

    test("a mirror with no recovery on record is refused", async () => {
      const id = seed();
      partial();
      await expectRefused(await approve(), id);
    });

    test("a mirror whose report is of another set is refused: a later run replaced it", async () => {
      const id = seed();
      partial();
      recovered([MISSING[0] as string]);
      await expectRefused(await approve(), id);
      recovered([MISSING[0] as string, "SHA256E-s9--dddd.edf"]);
      await expectRefused(await approve(), id);
    });

    test("a mirror whose report is of another tree is refused: an earlier snapshot's recovery", async () => {
      const id = seed();
      partial();
      // The same missing keys, in a tree of the same size that named another key.
      recovered(MISSING, DATASET, [...TREE.slice(0, 4), "SHA256E-s9--eeee.edf"]);
      await expectRefused(await approve(), id);
      recovered(MISSING, DATASET, TREE.slice(0, 4));
      await expectRefused(await approve(), id);
    });

    test("a dataset that is not a mirror is refused with the same gap and the same report", async () => {
      // By its id (a deposit band), and by its source (an `on` id that is not an OpenNeuro import).
      const deposit = seed({ dataset: "nm000501" });
      partial("nm000501");
      recovered(MISSING, "nm000501");
      await expectRefused(await approve("nm000501"), deposit);

      const other = seed({ dataset: "on000502" });
      db.run("UPDATE datasets SET source = NULL WHERE dataset_id = 'on000502'");
      partial("on000502");
      recovered(MISSING, "on000502");
      await expectRefused(await approve("on000502"), other);

      // The control: without the gap, neither is refused by the data gate.
      db.run("UPDATE import_jobs SET data_keys_missing = NULL, data_missing_digest = NULL");
      expect(await importDataUnverified(realD1(db), "nm000501")).toBe(false);
      expect(await importDataUnverified(realD1(db), "on000502")).toBe(false);
    });

    describe("a mirror quarantined because OpenNeuro refused its objects (#2897)", () => {
      const WEBHOOK_TOKEN = "import-release-webhook-token";
      const REFUSED = `${OPENNEURO_UPSTREAM_MARKER} [copy 1/2] 2 of 5 files failed (OpenNeuro refuses these objects: sub-01/eeg/a.edf, sub-02/eeg/b.edf)`;

      /** The job as recovery leaves a refused copy: quarantined, the marker kept, no check yet. */
      function quarantined(lastError: string | null = REFUSED, dataset = DATASET): number {
        const id = seed({ dataset, jobStatus: "quarantined", verified: null });
        db.run(
          "UPDATE import_jobs SET last_error = ?, data_verified_at = NULL, data_verified_keys = NULL, completed_at = datetime('now', '-10 minutes') WHERE dataset_id = ?",
          [lastError, dataset],
        );
        return id;
      }
      const postState = (body: unknown) => {
        envOverrides = { NEMAR_WEBHOOK_TOKEN: WEBHOOK_TOKEN };
        return app.request(
          "/webhooks/import-state",
          {
            method: "POST",
            headers: { "X-Webhook-Token": WEBHOOK_TOKEN, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
          env(),
          { waitUntil() {}, passThroughOnException() {} } as never,
        );
      };
      /** Finalize's own report of its check (`finalizing`), with `missing` not backed. */
      const postCheck = (missing: string[], dataset = DATASET) =>
        postState(
          dataVerifiedPayload(`ds${dataset.slice(2)}`, dataset, {
            commit: SCREENED_HEAD,
            keys: TREE.length - MISSING.length,
            ...(missing.length > 0
              ? {
                  missing: {
                    count: missing.length,
                    digest: keySetDigest(missing),
                    treeDigest: keySetDigest(TREE),
                  },
                }
              : {}),
          }),
        );
      /** The workflow's "Mark import complete" post: no check in it. */
      const postComplete = (dataset = DATASET) =>
        postState({
          dataset_id: dataset,
          source: "openneuro",
          source_id: `ds${dataset.slice(2)}`,
          stage: "finalize",
          status: "complete",
          workflow_run_url: "https://github.com/nemarDatasets/.github/actions/runs/1",
        });
      const jobStatus = (dataset = DATASET) =>
        (
          db.query("SELECT status FROM import_jobs WHERE dataset_id = ?").get(dataset) as {
            status: string;
          }
        ).status;
      const lifts = () =>
        db
          .query("SELECT resource_id, user_id, details FROM audit_log WHERE action = ?")
          .all(REFUSAL_QUARANTINE_LIFTED_AUDIT_ACTION) as {
          resource_id: string;
          user_id: number | null;
          details: string;
        }[];
      /** The post is answered as every refused regression is, and the job is where it was. */
      async function expectStillQuarantined(dataset = DATASET): Promise<void> {
        expect((await postComplete(dataset)).status).toBe(200);
        expect(jobStatus(dataset)).toBe("quarantined");
        expect(lifts()).toEqual([]);
        expect(await releaseHeldImport(env(), dataset, "sweep")).toBe("job-not-complete");
        expect(dispatches).toEqual([]);
      }

      test("a covered check and finalize's complete leave it complete, and the release takes it", async () => {
        const id = quarantined();
        recovered(MISSING);
        expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("job-not-complete");
        // Finalize reports its check as `finalizing`: recorded, and the quarantine stands.
        expect((await postCheck(MISSING)).status).toBe(200);
        expect(jobStatus()).toBe("quarantined");
        expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("job-not-complete");

        expect((await postComplete()).status).toBe(200);
        expect(jobStatus()).toBe("complete");
        const audit = lifts();
        expect(audit).toHaveLength(1);
        expect(audit[0]?.resource_id).toBe(DATASET);
        expect(audit[0]?.user_id).toBeNull();
        expect(JSON.parse(audit[0]?.details ?? "{}")).toMatchObject({
          from: "quarantined",
          to: "complete",
          cause: "upstream_inaccessible",
        });
        // What the run said is still readable (ADR 0051).
        const row = db
          .query("SELECT last_error, data_keys_missing FROM import_jobs WHERE dataset_id = ?")
          .get(DATASET) as { last_error: string; data_keys_missing: number };
        expect(row.last_error).toBe(REFUSED);
        expect(row.data_keys_missing).toBe(MISSING.length);

        expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("released");
        expect(approvals()).toHaveLength(1);
        expect(approvals()[0]?.client_payload).toMatchObject({
          dataset_id: DATASET,
          request_id: id,
        });
        // A second complete post writes no second audit row.
        expect((await postComplete()).status).toBe(200);
        expect(lifts()).toHaveLength(1);
      });

      test("a full check lifts it with no report, and so does a complete that carries its check", async () => {
        quarantined();
        expect((await postCheck([])).status).toBe(200);
        expect((await postComplete()).status).toBe(200);
        expect(jobStatus()).toBe("complete");
        expect(lifts()).toHaveLength(1);

        quarantined(REFUSED, "on000503");
        recovered(MISSING, "on000503");
        const carried = {
          ...dataVerifiedPayload("ds000503", "on000503", {
            commit: SCREENED_HEAD,
            keys: TREE.length - MISSING.length,
            missing: {
              count: MISSING.length,
              digest: keySetDigest(MISSING),
              treeDigest: keySetDigest(TREE),
            },
          }),
          status: "complete",
        };
        expect((await postState(carried)).status).toBe(200);
        expect(jobStatus("on000503")).toBe("complete");
        expect(lifts()).toHaveLength(2);
      });

      test("no check at all leaves it quarantined", async () => {
        quarantined();
        recovered(MISSING);
        await expectStillQuarantined();
      });

      test("a gap with no report leaves it quarantined: the check is refused, and a recorded one does not stand", async () => {
        quarantined();
        const res = await postCheck(MISSING);
        expect(res.status).toBe(409);
        expect(((await res.json()) as { code: string }).code).toBe("data_unverified");
        await expectStillQuarantined();
        // The same gap on the row itself, with no report behind it.
        db.run("UPDATE import_jobs SET data_verified_commit = ?, data_verified_keys = 3", [
          SCREENED_HEAD,
        ]);
        partial();
        await expectStillQuarantined();
      });

      test("a report that no longer covers the recorded gap leaves it quarantined", async () => {
        quarantined();
        recovered(MISSING);
        expect((await postCheck(MISSING)).status).toBe(200);
        // A later run replaced the report: another set, then another tree.
        recovered([MISSING[0] as string]);
        await expectStillQuarantined();
        recovered(MISSING, DATASET, [...TREE.slice(0, 4), "SHA256E-s9--eeee.edf"]);
        await expectStillQuarantined();
        // The control: the covering report again, and the same post lifts it.
        recovered(MISSING);
        expect((await postComplete()).status).toBe(200);
        expect(jobStatus()).toBe("complete");
      });

      test("a dataset that is not a mirror stays quarantined, with a full check and with a covered gap", async () => {
        // By its id (a deposit band), and by its source (an `on` id that is not an OpenNeuro import).
        for (const dataset of ["nm000501", "on000502"]) {
          quarantined(REFUSED, dataset);
          db.run("UPDATE datasets SET source = NULL WHERE dataset_id = 'on000502'");
          db.run(
            "UPDATE import_jobs SET data_verified_commit = ?, data_verified_keys = 3 WHERE dataset_id = ?",
            [SCREENED_HEAD, dataset],
          );
          expect((await postComplete(dataset)).status).toBe(200);
          expect(jobStatus(dataset)).toBe("quarantined");
          partial(dataset);
          recovered(MISSING, dataset);
          expect((await postComplete(dataset)).status).toBe(200);
          expect(jobStatus(dataset)).toBe("quarantined");
        }
        expect(lifts()).toEqual([]);
      });

      test("any other quarantine cause stays quarantined with the same covered check", async () => {
        const causes = [
          "quarantined: reached_complete",
          "quarantined: unambiguous_orphan",
          "quarantined: awaiting_publication_unrecorded",
          `${OPENNEURO_MIRROR_LAG_MARKER} the tag 1.0.1 is not on the mirror yet`,
          "auto-rollback failed: D1 error",
          "3 of 5 objects missing or wrong size at the destination",
          null,
        ];
        quarantined();
        recovered(MISSING);
        for (const cause of causes) {
          db.run("UPDATE import_jobs SET status = 'quarantined', last_error = ?", [cause]);
          expect((await postCheck(MISSING)).status).toBe(200);
          await expectStillQuarantined();
        }
        // The marker beside another cause, as the import scrub writes it when OpenNeuro does not
        // serve a header: prepare refused, nothing was pushed, and no finalize recorded a check.
        // And a mirror lag, the same way. With no check of this attempt, both stay quarantined.
        for (const cause of [
          `${OPENNEURO_UPSTREAM_MARKER} ${IMPORT_SCRUB_MARKER} refused: header-unreadable (3 header(s) could not be read). Nothing was pushed, and the copy phase did not run.`,
          `${OPENNEURO_MIRROR_LAG_MARKER} the tag 1.0.1 is not on the mirror yet`,
        ]) {
          db.run(
            "UPDATE import_jobs SET status = 'quarantined', last_error = ?, data_verified_at = NULL, data_verified_commit = NULL, data_verified_keys = NULL, data_keys_missing = NULL, data_missing_digest = NULL, data_tree_digest = NULL",
            [cause],
          );
          await expectStillQuarantined();
        }
        // The control: the refusal's own text on the same row, with its check recorded again.
        db.run("UPDATE import_jobs SET last_error = ?", [REFUSED]);
        expect((await postCheck(MISSING)).status).toBe(200);
        expect((await postComplete()).status).toBe(200);
        expect(jobStatus()).toBe("complete");
      });

      test("a rolled-back job and any other status over a quarantine are refused as before", async () => {
        quarantined();
        recovered(MISSING);
        expect((await postCheck(MISSING)).status).toBe(200);
        // Only `complete` lifts: no other status moves a quarantined job.
        for (const status of ["copying", "finalizing", "incomplete", "failed"]) {
          const res = await postState({
            dataset_id: DATASET,
            source: "openneuro",
            source_id: "ds000501",
            stage: "finalize",
            status,
          });
          expect(res.status).toBe(200);
          expect(jobStatus()).toBe("quarantined");
        }
        db.run("UPDATE import_jobs SET status = 'rolled_back'");
        expect((await postComplete()).status).toBe(200);
        expect(jobStatus()).toBe("rolled_back");
        expect(lifts()).toEqual([]);
      });
    });
  });
});

describe("the single re-screen is spent only by a screen that was dispatched", () => {
  test("a start GitHub refuses leaves it for the next trigger, which re-screens", async () => {
    seed({ screen: null });
    db.run("UPDATE publication_requests SET identifier_screen_status = 'unreported'");
    dispatchStatus["run-identifier-screen"] = 422;
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreen-failed");
    expect(refusedDispatches).toEqual(["run-identifier-screen"]);
    dispatchStatus = {};
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreened");
    expect(screens()).toHaveLength(1);
  });
});

describe("a dispatch outage spends the re-screen after a few failed starts", () => {
  test("at most three failed starts, so at most three admin mails per held mirror", async () => {
    seed({ screen: null });
    db.run("UPDATE publication_requests SET identifier_screen_status = 'unreported'");
    dispatchStatus["run-identifier-screen"] = 422;
    const outcomes: string[] = [];
    const mailsAfter: number[] = [];
    for (let tick = 0; tick < 6; tick++) {
      outcomes.push(await releaseHeldImport(env(), DATASET, "sweep"));
      // The watchdog mails a stored result once it is five minutes old: age it, and run it.
      db.run(
        "UPDATE publication_requests SET identifier_screen_at = datetime('now', '-10 minutes')",
      );
      await sweepIdentifierScreens(env());
      mailsAfter.push(mail.sent.length);
    }
    expect(outcomes).toEqual([
      "rescreen-failed",
      "rescreen-failed",
      "rescreen-failed",
      "rescreen-spent",
      "rescreen-spent",
      "rescreen-spent",
    ]);
    expect(refusedDispatches).toHaveLength(RESCREEN_MAX_FAILED_STARTS);
    // One mail per failed start (whatever it costs in sends), and none after the third.
    const perFailure = mailsAfter[0] as number;
    expect(perFailure).toBeGreaterThan(0);
    expect(mailsAfter).toEqual([
      perFailure,
      2 * perFailure,
      3 * perFailure,
      3 * perFailure,
      3 * perFailure,
      3 * perFailure,
    ]);
  });

  test("a first failure six hours old spends it too", async () => {
    const id = seed({ screen: null });
    db.run("UPDATE publication_requests SET identifier_screen_status = 'unreported'");
    db.run(
      `INSERT INTO audit_log (action, resource_type, resource_id, details, timestamp)
       VALUES (?, 'dataset', ?, ?, datetime('now', '-7 hours'))`,
      [RESCREEN_FAILED_AUDIT_ACTION, DATASET, JSON.stringify({ request_id: id })],
    );
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("rescreen-spent");
    expect(screens()).toEqual([]);
  });

  test("a start the re-run guard refuses is not counted as a failure", async () => {
    seed({ screen: null });
    db.run("UPDATE publication_requests SET identifier_screen_status = 'unreported'");
    dispatchStatus["run-identifier-screen"] = 422;
    // Two triggers at once: one claims the screen and fails to start it; the other finds that
    // screen pending, and the guard refuses it (null), which spends nothing.
    const outcomes = await Promise.all([
      releaseHeldImport(env(), DATASET, "screen-callback"),
      releaseHeldImport(env(), DATASET, "sweep"),
    ]);
    expect(outcomes.sort()).toEqual(["rescreen-failed", "screen-pending"]);
    const counted = db
      .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?")
      .get(RESCREEN_FAILED_AUDIT_ACTION) as { n: number };
    expect(counted.n).toBe(1);
  });
});

describe("the tick's window rotates", () => {
  test("requests that stay held go to the back once tried, and every held one is logged with its reason", async () => {
    // A window's worth of requests that stay held (their account is not an administrator), filed
    // first, and one releasable request filed after them.
    const member = await seedUser("member", "member");
    for (let n = 0; n < RELEASE_SWEEP_LIMIT; n++) {
      const id = seed({ dataset: `on0006${String(n).padStart(2, "0")}` });
      db.run(
        "UPDATE publication_requests SET requested_by = ?, requested_at = datetime('now', '-2 hours') WHERE id = ?",
        [member, id],
      );
    }
    seed({ dataset: "on000699" });
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    let first: Awaited<ReturnType<typeof sweepHeldImports>>;
    let second: Awaited<ReturnType<typeof sweepHeldImports>>;
    try {
      first = await sweepHeldImports(env());
      second = await sweepHeldImports(env());
    } finally {
      spy.mockRestore();
    }
    expect(first.tried).toBe(RELEASE_SWEEP_LIMIT);
    expect(first.released).toBe(0);
    // Without the rotation the same window would be tried again, and the last request never.
    expect(second.released).toBe(1);
    expect(approvals().map((d) => d.client_payload.dataset_id)).toEqual(["on000699"]);
    expect(lines).toContain("[import-release] on000600 (sweep): held, clicker-not-admin");
  });
});

describe("an importer-held import", () => {
  const HOLD = IMPORTER_HOLD_REASONS["history-holds-originals"];
  /** The importer's hold on this attempt's first request, and a person's new request after it. */
  function heldThenRequestedAgain(holdAt = "-30 minutes"): number {
    const first = seed();
    db.run(
      `UPDATE publication_requests SET status = 'denied', denied_reason = ?, denied_at = datetime('now'),
              requested_at = datetime('now', ?) WHERE id = ?`,
      [HOLD, holdAt, first],
    );
    db.run(
      `INSERT INTO publication_requests (dataset_id, requested_by, status, requested_at, updated_at)
       VALUES (?, ?, 'requested', datetime('now', '-5 minutes'), datetime('now', '-5 minutes'))`,
      [DATASET, importerId],
    );
    const id = db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM publication_requests").get()
      ?.id as number;
    markScreen(db, id, DATASET);
    return id;
  }

  test("every hold the importer writes begins with the words the server reads", () => {
    for (const reason of Object.values(IMPORTER_HOLD_REASONS)) {
      expect(reason.startsWith(IMPORTER_HOLD_PREFIX)).toBe(true);
    }
  });

  test("is never released by the server, by any trigger", async () => {
    heldThenRequestedAgain();
    expect(await releaseHeldImport(env(), DATASET, "screen-callback")).toBe("importer-held");
    expect((await sweepHeldImports(env())).tried).toBe(0);
    expect(dispatches).toEqual([]);
  });

  test("is approvable by hand: its data check is recorded, so the approval's data gate passes", async () => {
    const id = heldThenRequestedAgain();
    const res = await app.request(
      `/admin/publish/${DATASET}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${IMPORTER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      env(),
    );
    // Past every gate and marked; a mirror's ci_check passes (ADR 0179), and the run stops at
    // s3_public_read, which has no bucket here.
    expect(res.status).toBe(500);
    expect(((await res.json()) as { step: string }).step).toBe("s3_public_read");
    expect(request(id).approved_by).toBe(importerId);
    expect(request(id).status).toBe("approving");
  });

  test("a hold from an earlier attempt does not bind this one", async () => {
    heldThenRequestedAgain("-3 hours");
    expect(await releaseHeldImport(env(), DATASET, "sweep")).toBe("released");
  });
});

describe("the tick's rotation stamp", () => {
  test("a stamp that fails costs only that request's place, never the rest of the tick", async () => {
    seed();
    const failing = interceptingD1(realD1(db), (sql) => {
      if (sql.includes("SET auto_release_tried_at")) throw new Error("D1 is down");
    });
    const spy = spyOn(console, "error").mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof sweepHeldImports>>;
    try {
      result = await sweepHeldImports({ ...env(), DB: failing } as Bindings);
    } finally {
      spy.mockRestore();
    }
    expect(result.released).toBe(1);
    expect(result.errors).toBe(1);
    expect(approvals()).toHaveLength(1);
  });
});
