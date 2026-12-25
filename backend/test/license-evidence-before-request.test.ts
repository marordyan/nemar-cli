/**
 * License evidence before the publication request (ADR 0139, decision 7, amendment of 2026-11-28),
 * driven through the real routes on a real bun:sqlite database with every migration:
 * `POST /datasets/:id/publish/request`, `POST /admin/publish/:id/license-permission` with no open
 * request, and the review job's inputs and result callbacks.
 *
 * What is real: the routes behind their real key checks, the one shared lineage resolver over the
 * registries' RECORDED responses (`test/fixtures/license-lineage/`, served by its stand-in), the
 * permission rule, the ticket visibility predicate and the mail behind the real delivery fence
 * (captured through the recording EMAIL binding). GitHub is the harness's stand-in, which
 * answers this file's `dataset_description.json`. The registry hosts are routed to the recordings
 * by origin, and any other host is refused and noted, so a test that reached the real network
 * fails here. The one HTTP condition set is the stand-in's delay, past the request's deadline.
 *
 * CI TIER: unit-pure. Hermetic: an in-process Worker over a local database and local stand-ins.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { LICENSE_PERMISSION_RECORDED_FOR_OPEN_REQUEST } from "../../shared/license-permission";
import { PUBLICATION_PROMPT_VERSION, REVIEW_INPUTS } from "../../shared/publication-review";
import {
  type StandIn,
  standInUrlFor,
  startStandIn,
} from "../../test/fixtures/license-lineage/stand-in";
import { previousDenialOf } from "../src/services/publication-review-inputs";
import { withMailCapture } from "./helpers/cloudflare-email";
import { realD1 } from "./helpers/d1";
import {
  SCREENED_HEAD,
  evidenceFor,
  goodPublicationReport,
  seedPublicationReview,
  seedUser,
  textOf,
} from "./helpers/publication-review";
import { PROD_DATASET, createHarness, hookedD1 } from "./helpers/publication-review-harness";

const h = createHarness();

const ADMIN_KEY = "licev-admin-key-0123456789abcdef0123456";
const DEPOSITOR_KEY = "licev-depositor-key-0123456789abcdef01";
const DEPOSITOR_EMAIL = "licev-depositor@example.org";
const EVIDENCE = "EVIDENCE-SENTINEL the authors' email of 2026-11-27 accepting CC BY 4.0";
const REQUEST_AGAIN =
  "Once an administrator has recorded it (you will get a reply on the ticket), request publication again.";

// Recorded sources (test/fixtures/license-lineage/README.md) and what each makes of a CC-BY-4.0 copy.
const ZENODO_NC = "10.5281/zenodo.22967622"; // CC-BY-NC: needs_permission
const ZENODO_SA = "10.5281/zenodo.24015383"; // CC-BY-SA: share_alike_mismatch
const PN_CRED = "10.13026/5ntk-km72"; // PhysioNet credentialed: redistribution_prohibited
const ARTICLE = "10.1038/s41597-019-0027-4"; // a journal article: source_is_publication
const ZENODO_BY = "10.5281/zenodo.24539621"; // CC-BY: compatible_attribution
const UNRECORDED = "10.5281/zenodo.99999999"; // answered 404 everywhere: unresolved
const FAILING = "10.5281/zenodo.88888888"; // answered 503 everywhere: fetch_failed, unresolved

let registries: StandIn;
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

let depositorId = 0;
let adminId = 0;

beforeEach(async () => {
  registries = startStandIn();
  // The owner's switch, on as in production [vars].
  h.envOverrides = { LICENSE_EVIDENCE_GATE: "on" };
  registries.override(UNRECORDED.slice(3), { status: 404 });
  registries.override(FAILING.slice(3), { status: 503 });
  refused.length = 0;
  adminId = await seedUser(h.db, "licevadmin", "admin", ADMIN_KEY, {
    email: "licevadmin@example.org",
  });
  depositorId = await seedUser(h.db, "licevdepositor", "member", DEPOSITOR_KEY, {
    email: DEPOSITOR_EMAIL,
  });
  await seedUser(h.db, "nemarAdmin", "admin", "licev-service-key-0123456789abcdef0123");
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

/** The repository's description declares `License` and one SourceDatasets DOI. */
function declares(doi: string | string[], license = "CC-BY-4.0"): void {
  const description = JSON.stringify({
    Name: "A sufficiently descriptive dataset title",
    Authors: ["Ada Lovelace"],
    EthicsApprovals: ["Approved by an institutional review board"],
    License: license,
    SourceDatasets: (Array.isArray(doi) ? doi : [doi]).map((d) => ({ DOI: d })),
  });
  h.githubAnswer = (req, path) =>
    req.method === "GET" && /\/contents\/dataset_description\.json$/.test(path)
      ? Response.json({ encoding: "base64", content: btoa(description) })
      : null;
}

/**
 * Run a request's first review through the real callbacks: the Worker serves its inputs (and stores
 * the lineage it served as the basis), then the job's report is stored and the after-store steps
 * run. Returns the basis outcome served and how many close mails went out.
 */
async function reviewThrough(
  requestId: number,
): Promise<{ basisOutcome: string; closeMails: number }> {
  const reviewId = seedPublicationReview(h.db, {
    requestId,
    datasetId: PROD_DATASET,
    state: "dispatched",
    claimed: true,
  });
  h.db.run(
    "UPDATE publication_requests SET identifier_screen_status = 'clean', identifier_screen_report = ? WHERE id = ?",
    [JSON.stringify({ version: 1, head: SCREENED_HEAD }), requestId],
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
  const basisOutcome = JSON.parse(String(h.review(reviewId).lineage_basis)).outcome as string;
  return withMailCapture(async (calls) => {
    const res = await h.result(reviewId, {
      outcome: "reported",
      report: goodPublicationReport({
        v: 2,
        evidence: {
          ...evidenceFor(SCREENED_HEAD, false),
          inputs: Object.fromEntries(REVIEW_INPUTS.map((i) => [i, "absent"])),
          lineage: { outcome: basisOutcome, credited: true },
        },
        note_answer: "not_asked",
        record: {
          prompt_version: PUBLICATION_PROMPT_VERSION,
          models: [{ model: "claude-opus-5-5", effort: "medium" }],
          input_digest: "cd".repeat(32),
          resolver_version: null,
          enrichment_source: null,
        },
      }),
    });
    expect(res.status).toBe(200);
    const closeMails = calls.filter((m) =>
      m.subject.startsWith("Publication request closed"),
    ).length;
    return { basisOutcome, closeMails };
  });
}

async function requestPublication(key = DEPOSITOR_KEY) {
  const res = await h.app.request(
    `/datasets/${PROD_DATASET}/publish/request`,
    { method: "POST", headers: { Authorization: `Bearer ${key}` } },
    h.env(),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function record(body: Record<string, unknown>, datasetId = PROD_DATASET) {
  const res = await h.app.request(
    `/admin/publish/${datasetId}/license-permission`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_KEY}` },
      body: JSON.stringify(body),
    },
    h.env(),
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

function ticket(sender = "licev-authors@example.org"): number {
  const row = h.db
    .query<{ id: number }, [string, string]>(
      `INSERT INTO mail_tickets (ref, queue_tag, requester_email, subject, restricted)
       VALUES ('amber-falcon-river', 'support', ?, ?, 0) RETURNING id`,
    )
    .get(sender, `Fwd: permission for ${PROD_DATASET}`);
  return row?.id as number;
}

const requestRows = () =>
  h.db.query("SELECT * FROM publication_requests ORDER BY id").all() as Record<string, unknown>[];

const auditCount = (action: string) =>
  (
    h.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action) as {
      n: number;
    }
  ).n;

// ============================================================================

describe("a request whose lineage needs evidence is refused, and nothing is written", () => {
  const cases: Array<[string, string, string]> = [
    [ZENODO_NC, "needs_permission", "from the original authors"],
    [ZENODO_SA, "share_alike_mismatch", "from the original authors"],
    [PN_CRED, "redistribution_prohibited", "from the repository that holds the upstream data"],
    [ARTICLE, "source_is_publication", "SourceDatasets"],
  ];
  for (const [doi, outcome, fromWhom] of cases) {
    test(`${outcome}: refused with the outcome's message, no row, no review, no mail`, async () => {
      declares(doi);
      await withMailCapture(async (calls) => {
        const { status, body } = await requestPublication();
        expect(status).toBe(422);
        expect(body.error).toBe("license_evidence_needed");
        expect(body.code).toBe("license_evidence_needed");
        expect(body.lineage_outcome).toBe(outcome);
        const message = String(body.evidence_request);
        expect(message).toContain(fromWhom);
        expect(message).toContain("support@nemar.org");
        expect(message).toContain(`quoting ${PROD_DATASET}`);
        expect(message).toContain(REQUEST_AGAIN);
        expect(String(body.message)).toStartWith(
          `${PROD_DATASET} needs license evidence before publication can be requested. Nothing was recorded.`,
        );
        if (outcome === "source_is_publication") {
          expect(message).toContain("Name the dataset the data came from");
        }
        expect(requestRows()).toHaveLength(0);
        expect(h.reviews()).toHaveLength(0);
        expect(h.dispatches()).toHaveLength(0);
        expect(calls).toHaveLength(0);
      });
    });
  }

  test("a lineage that needs no evidence goes through as before", async () => {
    declares(ZENODO_BY);
    await withMailCapture(async () => {
      const { status, body } = await requestPublication();
      expect(status).toBe(200);
      expect(body.status).toBe("requested");
      expect(requestRows()).toHaveLength(1);
    });
  });
});

describe("never refused on a failure: an administrator decides", () => {
  test("unresolved (no registry holds the source) lets the request through", async () => {
    declares(UNRECORDED);
    await withMailCapture(async () => {
      const { status } = await requestPublication();
      expect(status).toBe(200);
      expect(requestRows()).toHaveLength(1);
    });
  });

  test("a lineage that cannot be computed in time lets the request through", async () => {
    declares(ZENODO_NC);
    // The registry answers well after the request's deadline.
    registries.override("zenodo.22967622", { delayMs: 3_000 });
    h.envOverrides = { ...h.envOverrides, LICENSE_GATE_DEADLINE_MS: "300" };
    await withMailCapture(async () => {
      const started = Date.now();
      const { status } = await requestPublication();
      expect(status).toBe(200);
      expect(Date.now() - started).toBeLessThan(2_500);
      expect(requestRows()).toHaveLength(1);
    });
  });

  test("a repository read that fails lets the request through", async () => {
    // The lineage's description read (the request's first, with the transport's three attempts)
    // fails; the submission minimums' own read of it, later, succeeds, so the request is otherwise
    // acceptable.
    declares(ZENODO_NC);
    const answer = h.githubAnswer;
    let reads = 0;
    h.githubAnswer = (req, path) => {
      if (/\/contents\/dataset_description\.json$/.test(path) && reads++ < 3) {
        return new Response("{}", { status: 500 });
      }
      return answer?.(req, path) ?? null;
    };
    await withMailCapture(async () => {
      const { status } = await requestPublication();
      expect(reads).toBeGreaterThan(3);
      expect(status).toBe(200);
      expect(requestRows()).toHaveLength(1);
    });
  });
});

describe("evidence recorded with no open request covers the next request", () => {
  test("recorded against the dataset, the next request goes through and its review does not close it", async () => {
    declares(ZENODO_NC);
    const ticketId = ticket();
    expect((await requestPublication()).status).toBe(422);

    const dry = await record({ ticket_id: ticketId, evidence: EVIDENCE });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({
      applied: false,
      against: "dataset",
      request_id: null,
      review_id: null,
      outcome: "needs_permission",
      target_license: "cc-by",
    });
    expect((dry.body.sources as { id: string }[]).map((s) => s.id)).toEqual([ZENODO_NC]);
    expect(dry.text).not.toContain("EVIDENCE-SENTINEL");

    await withMailCapture(async (calls) => {
      const applied = await record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true });
      expect(applied.status).toBe(200);
      expect(applied.body.applied).toBe(true);
      expect(applied.body.mail).toEqual({ administrators: "not_ready", depositor: "sent" });
      const told = calls.filter((m) => m.subject === `License evidence recorded: ${PROD_DATASET}`);
      expect(told.map((m) => m.to)).toEqual([DEPOSITOR_EMAIL]);
      expect(textOf(told[0]?.html ?? "")).toContain(
        `Request publication again: nemar dataset publish request ${PROD_DATASET}`,
      );
      expect(JSON.stringify(calls)).not.toContain("EVIDENCE-SENTINEL");
    });
    // With no request ever made, it is recorded against request 0, and it is audited.
    expect(
      h.db.query("SELECT request_id, outcome, recorded_by FROM license_permissions").all(),
    ).toEqual([{ request_id: 0, outcome: "needs_permission", recorded_by: adminId }]);
    expect(auditCount("license_permission_recorded")).toBe(1);
    // Recorded once: a second apply is already covered.
    expect((await record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true })).body.code).toBe(
      "already_covered",
    );

    // The request now goes through.
    const accepted = await withMailCapture(() => requestPublication());
    expect(accepted.status).toBe(200);
    const [row] = requestRows();
    const requestId = Number(row?.id);

    // Its review is served the same lineage and covered by the permission: it is not closed.
    const review = await reviewThrough(requestId);
    expect(review.basisOutcome).toBe("needs_permission");
    expect(review.closeMails).toBe(0);
    expect(h.requestRow(requestId)).toMatchObject({ status: "requested", closed_outcome: null });
  });

  test("with no open request: a lineage that needs nothing, and an unknown dataset, are refused", async () => {
    declares(ZENODO_BY);
    const ticketId = ticket();
    const none = await record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true });
    expect(none.status).toBe(409);
    expect(none.body.code).toBe("no_evidence_needed");
    const unknown = await record({ ticket_id: ticketId, evidence: EVIDENCE }, "nm000481");
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("dataset_not_found");
    // A request named where none is open is refused, not recorded against the dataset.
    declares(ZENODO_NC);
    const named = await record({ ticket_id: ticketId, evidence: EVIDENCE, request_id: 7 });
    expect(named.body.code).toBe("request_mismatch");
    // An unknown ticket is still refused.
    const noTicket = await record({ ticket_id: 999_999, evidence: EVIDENCE, apply: true });
    expect(noTicket.body.code).toBe("ticket_not_found");
    expect(h.db.query("SELECT COUNT(*) AS n FROM license_permissions").get()).toEqual({ n: 0 });
  });

  test("a permission recorded for other sources does not cover the request", async () => {
    declares(ZENODO_NC);
    const ticketId = ticket();
    expect(
      (
        await withMailCapture(() =>
          record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true }),
        )
      ).status,
    ).toBe(200);
    declares(ZENODO_SA);
    const res = await requestPublication();
    expect(res.status).toBe(422);
    expect(res.body.lineage_outcome).toBe("share_alike_mismatch");
  });
});

describe("review of #2523: an unresolved co-source never refuses or closes a covered request", () => {
  test("a registry 5xx alone lets the request through", async () => {
    declares(FAILING);
    await withMailCapture(async () => {
      const { status } = await requestPublication();
      expect(status).toBe(200);
      expect(requestRows()).toHaveLength(1);
    });
  });

  test("a covered blocker with a co-source whose registry fails: through at the request, not closed by the review", async () => {
    declares(ZENODO_NC);
    const ticketId = ticket();
    expect(
      (
        await withMailCapture(() =>
          record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true }),
        )
      ).status,
    ).toBe(200);
    // The same blocker, and a second source whose registry answers 503 this time.
    declares([ZENODO_NC, FAILING]);
    const accepted = await withMailCapture(() => requestPublication());
    expect(accepted.status).toBe(200);
    const requestId = Number(requestRows()[0]?.id);
    const review = await reviewThrough(requestId);
    expect(review.basisOutcome).toBe("needs_permission");
    expect(review.closeMails).toBe(0);
    expect(h.requestRow(requestId)).toMatchObject({ status: "requested", closed_outcome: null });
  });

  test("a permission recorded with a failing co-source names only the blocker", async () => {
    declares([ZENODO_NC, FAILING]);
    const ticketId = ticket();
    const dry = await record({ ticket_id: ticketId, evidence: EVIDENCE });
    expect(dry.body.outcome).toBe("needs_permission");
    expect((dry.body.sources as { id: string }[]).map((x) => x.id)).toEqual([ZENODO_NC]);
  });
});

describe("review of #2523: an open request with no reviewed lineage is recorded against the dataset", () => {
  test("an open request not yet reviewed takes the evidence, and its review is then covered", async () => {
    // A request recorded before the gate existed (or while it was off), not yet reviewed.
    declares(ZENODO_NC);
    h.envOverrides = {};
    const recorded = await withMailCapture(() => requestPublication());
    expect(recorded.status).toBe(200);
    h.envOverrides = { LICENSE_EVIDENCE_GATE: "on" };
    const requestId = Number(requestRows()[0]?.id);
    const ticketId = ticket();
    const applied = await withMailCapture(() =>
      record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true }),
    );
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({
      against: "dataset",
      open_request_id: requestId,
      message: LICENSE_PERMISSION_RECORDED_FOR_OPEN_REQUEST,
    });
    expect(String(applied.body.message)).not.toContain("next publication request");
    expect(h.db.query("SELECT request_id FROM license_permissions").all()).toEqual([
      { request_id: requestId },
    ]);
    const review = await reviewThrough(requestId);
    expect(review.closeMails).toBe(0);
    expect(h.requestRow(requestId)).toMatchObject({ status: "requested", closed_outcome: null });
  });
});

describe("review of #2523: a closed request is not a denial for a resubmission", () => {
  test("the next request does not link to it, and its review is told of no previous denial", async () => {
    declares(ZENODO_NC);
    h.envOverrides = {};
    await withMailCapture(() => requestPublication());
    h.envOverrides = { LICENSE_EVIDENCE_GATE: "on" };
    const first = Number(requestRows()[0]?.id);
    const closed = await reviewThrough(first);
    expect(closed.closeMails).toBe(1);
    expect(h.requestRow(first)).toMatchObject({
      status: "denied",
      closed_outcome: "license_evidence_needed",
    });
    const status = await h.app.request(
      `/datasets/${PROD_DATASET}/publish/status`,
      { headers: { Authorization: `Bearer ${DEPOSITOR_KEY}` } },
      h.env(),
    );
    expect(((await status.json()) as Record<string, unknown>).denied_by_kind).toBeNull();
    // Evidence recorded, the depositor requests again: not a resubmission of a denial.
    const ticketId = ticket();
    await withMailCapture(() => record({ ticket_id: ticketId, evidence: EVIDENCE, apply: true }));
    expect((await withMailCapture(() => requestPublication())).status).toBe(200);
    const second = requestRows()[1];
    expect(second?.previous_request_id).toBeNull();
    // Even a link set by hand is no previous denial for the review.
    h.db.run("UPDATE publication_requests SET previous_request_id = ? WHERE id = ?", [
      first,
      second?.id,
    ]);
    expect(await previousDenialOf(h.env().DB, PROD_DATASET, first)).toBeNull();
  });
});

describe("review of #2523: a permission recorded during the close prevents it", () => {
  test("recorded between the coverage read and the guarded write: not closed, no mail", async () => {
    declares(ZENODO_NC);
    h.envOverrides = {};
    await withMailCapture(() => requestPublication());
    const requestId = Number(requestRows()[0]?.id);
    // The permission lands inside the close's batch, just before it runs.
    let landed = false;
    h.envOverrides = {
      LICENSE_EVIDENCE_GATE: "on",
      DB: hookedD1(realD1(h.db), {
        batch: async (sqls) => {
          if (landed || !sqls.some((q) => /closed_outcome = 'license_evidence_needed'/.test(q))) {
            return;
          }
          landed = true;
          h.db.run(
            `INSERT INTO license_permissions
               (dataset_id, request_id, outcome, target_license, source_ids, ticket_id, evidence, recorded_by)
             VALUES (?, ?, 'needs_permission', 'cc-by', ?, 1, 'x', ?)`,
            [PROD_DATASET, requestId, JSON.stringify([ZENODO_NC]), adminId],
          );
        },
      }),
    };
    const review = await reviewThrough(requestId);
    expect(landed).toBe(true);
    expect(review.closeMails).toBe(0);
    expect(h.requestRow(requestId)).toMatchObject({ status: "requested", closed_outcome: null });
  });
});
