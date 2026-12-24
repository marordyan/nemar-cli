/**
 * The ethics statement as a recommendation, at approval (ADR 0139, amendment of 2026-11-28).
 *
 * Through the real approve route: a request whose review in force found only an incomplete ethics
 * statement passes the review gate (the parser answers its question from the other findings), and
 * the approval's `notify_user` step mails the owner the recommendation and opens one issue,
 * "Complete the ethics statement", on the dataset's repository. Once per dataset: a second approval
 * sends nothing. Real engine only: bun:sqlite behind the realD1 shim, the real auth middleware, the
 * real mail builders behind the real delivery fence with the recording EMAIL binding, and GitHub as a `Bun.serve()` stand-in that records each issue it is asked
 * to open. Nothing leaves the machine.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { Hono } from "hono";
import {
  ETHICS_ISSUE_LABEL,
  ETHICS_ISSUE_TITLE,
  ethicsRecommendationSubject,
} from "../../shared/ethics-recommendation";
import { RECOMMENDATION_TEXT } from "../../shared/publication-review";
import { PUBLICATION_STEPS } from "../../shared/publication-steps.js";
import { adminRoutes } from "../src/routes/admin";
import { deleteDatasetCascade } from "../src/services/deletion";
import {
  ETHICS_CLAIM_STALE_MINUTES,
  ETHICS_RECOMMENDATION_AUDIT_ACTION,
  type EthicsRecommendationArgs,
  recommendEthicsAtApproval,
} from "../src/services/ethics-recommendation";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { SCREENED_HEAD, mainRefAnswer } from "./helpers/identifier-screen";
import {
  evidenceFor,
  goodPublicationReport,
  seedPublicationReview,
  seedScreenedRequest,
  textOf,
} from "./helpers/publication-review";

const ADMIN_KEY = "ethics-rec-admin-key-0123456789abcdef0123456789abcdef";
const DATASET = "nm000493";
const OWNER_EMAIL = `depositor_${DATASET}@example.org`;

/** Everything done but the logged no-op steps and the notification. */
const DONE_BUT_NOTIFY = PUBLICATION_STEPS.filter(
  (s) => s !== "upload_to_zenodo" && s !== "sync_nemar" && s !== "notify_user",
);

let server: Server;
let issues: { path: string; title: string; body: string; labels: string[] }[] = [];
let listings = 0;
let failedPosts = 0;
let issueStatus = 201;
let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let adminId: number;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const ref = mainRefAnswer(req);
      if (ref) return ref;
      const url = new URL(req.url);
      // The label listing a retry asks first: the issues opened here, open and labeled.
      if (req.method === "GET" && /^\/repos\/nemarDatasets\/[^/]+\/issues$/.test(url.pathname)) {
        listings += 1;
        const label = url.searchParams.get("labels");
        return Response.json(
          issueStatus >= 400
            ? []
            : issues
                .map((i, n) => ({ ...i, n: n + 1 }))
                .filter((i) => i.path === url.pathname && i.labels.includes(label ?? ""))
                .map((i) => ({
                  number: i.n,
                  html_url: `https://github.com${url.pathname.replace("/repos", "")}/${i.n}`,
                  state: "open",
                  title: i.title,
                })),
        );
      }
      if (req.method === "POST" && /^\/repos\/nemarDatasets\/[^/]+\/issues$/.test(url.pathname)) {
        const body = (await req.json()) as { title: string; body: string; labels: string[] };
        if (issueStatus >= 400) {
          failedPosts += 1;
          return new Response("simulated failure", { status: issueStatus });
        }
        issues.push({
          path: url.pathname,
          title: body.title,
          body: body.body,
          labels: body.labels,
        });
        return Response.json(
          {
            number: issues.length,
            html_url: `https://github.com${url.pathname.replace("/repos", "")}/${issues.length}`,
            state: "open",
            title: body.title,
          },
          { status: 201 },
        );
      }
      // The dataset cascade deletes the repository first, and the reset recreates it.
      if (/^\/repos\/nemarDatasets\/[^/]+$/.test(url.pathname) && req.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

afterEach(() => {
  db.close();
});

function env(over: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "production",
    GITHUB_ADMIN_PAT: "ghp_ethics_recommendation_test",
    EMAIL: CAPTURE_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    PUBLICATION_REVIEW_ENABLED: "1",
    ...over,
  } as Bindings;
}

const PASSED = {
  complete_and_honest: "pass",
  meets_standards: "pass",
  authors_and_license: "pass",
  name_adequate: "pass",
};

/**
 * A v1 report whose `meets_standards` the model could not settle, with `findings` on it: with the
 * recommendation alone it passes (ADR 0139, amended 2026-11-28, review round 1).
 */
function reportWith(
  findings: Record<string, unknown>[],
  anonymous = false,
): Record<string, unknown> {
  return goodPublicationReport({
    questions: { ...PASSED, meets_standards: "unknown" },
    findings,
    evidence: evidenceFor(SCREENED_HEAD, anonymous),
  });
}

const ETHICS = {
  question: "meets_standards",
  severity: "blocker",
  code: "ethics_statement_inadequate",
  document: "dataset_description",
  note: "The statement names no board.",
};

beforeEach(async () => {
  issues = [];
  listings = 0;
  failedPosts = 0;
  issueStatus = 201;
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        service_access, given_name, family_name)
     VALUES ('ethicsadmin', 'ethicsadmin@example.org', 'x', 'approved', 'admin', 1, 1, 'Ada', 'Admin')`,
  );
  adminId = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'ethicsadmin'")
    .get()?.id as number;
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    adminId,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
});

/** A request for DATASET at its notification step, whose review in force has `findings`. */
function seedReviewed(findings: Record<string, unknown>[], anonymous = false): number {
  const { requestId } = seedScreenedRequest(db, { datasetId: DATASET, anonymous });
  db.run("UPDATE publication_requests SET steps_completed = ? WHERE id = ?", [
    JSON.stringify(DONE_BUT_NOTIFY),
    requestId,
  ]);
  seedPublicationReview(db, {
    requestId,
    datasetId: DATASET,
    state: "reported",
    anonymous,
    report: reportWith(findings, anonymous),
  });
  return requestId;
}

async function approve(e: Bindings = env()): Promise<Response> {
  return app.request(
    `/admin/publish/${DATASET}/approve`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resume: true }),
    },
    e,
  );
}

const told = () =>
  db
    .query<{ mail_state: string | null; issue_url: string | null; request_id: number }, [string]>(
      "SELECT mail_state, issue_url, request_id FROM ethics_recommendations WHERE dataset_id = ?",
    )
    .get(DATASET);

describe("at approval, an incomplete ethics statement is recommended, once per dataset", () => {
  test("the review passes, the owner is mailed, and one issue is opened on the repository", async () => {
    const requestId = seedReviewed([ETHICS]);
    await withMailCapture(async (calls) => {
      const res = await approve();
      expect(res.status).toBe(200);
      const toOwner = sendsTo(calls, OWNER_EMAIL);
      expect(toOwner.map((m) => m.subject)).toEqual([
        `Dataset published: ${DATASET}`,
        ethicsRecommendationSubject(DATASET),
      ]);
      const text = textOf(toOwner[1]?.html ?? "");
      expect(text).toContain(RECOMMENDATION_TEXT.ethics_statement_inadequate);
      expect(text).toContain("did not hold the publication back");
      // Nothing a model wrote reaches the depositor.
      expect(text).not.toContain("names no board");
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe(`/repos/nemarDatasets/${DATASET}/issues`);
    expect(issues[0]?.title).toBe(ETHICS_ISSUE_TITLE);
    expect(issues[0]?.body).toContain(RECOMMENDATION_TEXT.ethics_statement_inadequate);
    expect(told()).toEqual({
      mail_state: "sent",
      issue_url: `https://github.com/nemarDatasets/${DATASET}/issues/1`,
      request_id: requestId,
    });
    const audit = db
      .query<{ details: string }, [string, string]>(
        "SELECT details FROM audit_log WHERE action = ? AND resource_id = ?",
      )
      .all(ETHICS_RECOMMENDATION_AUDIT_ACTION, DATASET);
    expect(audit).toHaveLength(1);
  });

  test("a second approval of the dataset mails nothing and opens no second issue", async () => {
    const requestId = seedReviewed([ETHICS]);
    await withMailCapture(async () => {
      expect((await approve()).status).toBe(200);
    });
    const args = {
      requestId,
      datasetId: DATASET,
      repoName: DATASET,
      pat: "ghp_ethics_recommendation_test",
      owner: { email: OWNER_EMAIL },
      approverId: adminId,
    };
    await withMailCapture(async (calls) => {
      // Twice, and twice at once: the claim is one row.
      const outcomes = await Promise.all([
        recommendEthicsAtApproval(env(), args),
        recommendEthicsAtApproval(env(), args),
      ]);
      expect(outcomes).toEqual([{ kind: "already" }, { kind: "already" }]);
      expect(sendsTo(calls, OWNER_EMAIL)).toHaveLength(0);
    });
    expect(issues).toHaveLength(1);
  });

  test("a review with no recommendation sends nothing", async () => {
    const requestId = seedReviewed([]);
    // The model's fail with no finding is filled as "other": the review fails, so this request
    // goes through the direct call rather than the gated route.
    await withMailCapture(async (calls) => {
      const outcome = await recommendEthicsAtApproval(env(), {
        requestId,
        datasetId: DATASET,
        repoName: DATASET,
        pat: "ghp_ethics_recommendation_test",
        owner: { email: OWNER_EMAIL },
        approverId: adminId,
      });
      expect(outcome).toEqual({ kind: "none" });
      expect(calls).toHaveLength(0);
    });
    expect(issues).toHaveLength(0);
    expect(told()).toBeNull();
  });

  test("ethics_statement_missing is not a recommendation: nothing is sent for it", async () => {
    const requestId = seedReviewed([{ ...ETHICS, code: "ethics_statement_missing" }]);
    const outcome = await recommendEthicsAtApproval(env(), {
      requestId,
      datasetId: DATASET,
      repoName: DATASET,
      pat: "ghp_ethics_recommendation_test",
      owner: { email: OWNER_EMAIL },
      approverId: adminId,
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(issues).toHaveLength(0);
  });

  test("when neither the mail nor the issue went out, the claim is given back for the next approval", async () => {
    const requestId = seedReviewed([ETHICS]);
    issueStatus = 500;
    const args = {
      requestId,
      datasetId: DATASET,
      repoName: DATASET,
      pat: "ghp_ethics_recommendation_test",
      owner: { email: OWNER_EMAIL },
      approverId: adminId,
    };
    await withMailCapture(
      async () => {
        const outcome = await recommendEthicsAtApproval(env(), args);
        expect(outcome).toEqual({ kind: "sent", mail: "failed", issueUrl: null });
      },
      { code: "E_INTERNAL_SERVER_ERROR" },
    );
    expect(told()).toBeNull();
    // The next approval tries again, and this time both go out.
    issueStatus = 201;
    await withMailCapture(async (calls) => {
      const outcome = await recommendEthicsAtApproval(env(), args);
      expect(outcome).toMatchObject({ kind: "sent", mail: "sent" });
      expect(sendsTo(calls, OWNER_EMAIL)).toHaveLength(1);
    });
    expect(told()?.mail_state).toBe("sent");
  });

  test("the dev fence holds the mail back; the issue still records the recommendation", async () => {
    const requestId = seedReviewed([ETHICS]);
    await withMailCapture(async (calls) => {
      const outcome = await recommendEthicsAtApproval(env({ ENVIRONMENT: "dev" }), {
        requestId,
        datasetId: DATASET,
        repoName: DATASET,
        pat: "ghp_ethics_recommendation_test",
        owner: { email: OWNER_EMAIL },
        approverId: adminId,
      });
      expect(outcome).toMatchObject({ kind: "sent", mail: "fenced" });
      expect(calls).toHaveLength(0);
    });
    expect(told()?.mail_state).toBe("fenced");
    expect(issues).toHaveLength(1);
  });

  test("an anonymous release: the mail and the issue name nobody", async () => {
    const requestId = seedReviewed([ETHICS], true);
    const owner = db
      .query<
        { username: string; email: string; given_name: string; family_name: string },
        [string]
      >(
        `SELECT u.username, u.email, u.given_name, u.family_name FROM users u
           JOIN datasets d ON d.owner_user_id = u.id WHERE d.dataset_id = ?`,
      )
      .get(DATASET);
    if (!owner) throw new Error("no owner");
    await withMailCapture(async (calls) => {
      const outcome = await recommendEthicsAtApproval(env(), argsOf(requestId));
      expect(outcome).toMatchObject({ kind: "sent", mail: "sent" });
      const mail = sendsTo(calls, OWNER_EMAIL);
      expect(mail).toHaveLength(1);
      const words = [
        textOf(mail[0]?.html ?? ""),
        mail[0]?.subject ?? "",
        issues[0]?.title ?? "",
        issues[0]?.body ?? "",
      ].join("\n");
      for (const who of [owner.username, owner.email, owner.given_name, owner.family_name]) {
        expect(words).not.toContain(who);
      }
      expect(issues).toHaveLength(1);
    });
  });

  test("two claims at once send one mail and open one issue", async () => {
    const requestId = seedReviewed([ETHICS]);
    await withMailCapture(async (calls) => {
      const outcomes = await Promise.all([
        recommendEthicsAtApproval(env(), argsOf(requestId)),
        recommendEthicsAtApproval(env(), argsOf(requestId)),
      ]);
      expect(outcomes.filter((o) => o.kind === "sent")).toHaveLength(1);
      expect(outcomes.filter((o) => o.kind === "already")).toHaveLength(1);
      expect(sendsTo(calls, OWNER_EMAIL)).toHaveLength(1);
    });
    expect(issues).toHaveLength(1);
  });

  test("a stale claim that recorded nothing is retried, and finds the issue it had opened", async () => {
    const requestId = seedReviewed([ETHICS]);
    // A run that opened the issue and stopped before recording anything.
    issues.push({
      path: `/repos/nemarDatasets/${DATASET}/issues`,
      title: ETHICS_ISSUE_TITLE,
      body: "opened by the stopped run",
      labels: [ETHICS_ISSUE_LABEL],
    });
    db.run(
      `INSERT INTO ethics_recommendations (dataset_id, request_id, claimed_at)
       VALUES (?, ?, datetime('now', ?))`,
      [DATASET, requestId, `-${ETHICS_CLAIM_STALE_MINUTES + 1} minutes`],
    );
    await withMailCapture(async (calls) => {
      const outcome = await recommendEthicsAtApproval(env(), argsOf(requestId));
      expect(outcome).toEqual({
        kind: "sent",
        mail: "sent",
        issueUrl: `https://github.com/nemarDatasets/${DATASET}/issues/1`,
      });
      expect(sendsTo(calls, OWNER_EMAIL)).toHaveLength(1);
    });
    // Looked up, and not opened again.
    expect(listings).toBe(1);
    expect(issues).toHaveLength(1);
    expect(told()?.issue_url).toBe(`https://github.com/nemarDatasets/${DATASET}/issues/1`);
  });

  test("a fresh claim that recorded nothing is another run's, still sending: nothing is sent", async () => {
    const requestId = seedReviewed([ETHICS]);
    db.run("INSERT INTO ethics_recommendations (dataset_id, request_id) VALUES (?, ?)", [
      DATASET,
      requestId,
    ]);
    await withMailCapture(async (calls) => {
      expect(await recommendEthicsAtApproval(env(), argsOf(requestId))).toEqual({
        kind: "already",
      });
      expect(calls).toHaveLength(0);
    });
    expect(issues).toHaveLength(0);
  });

  test("deleting the dataset removes its recommendation, and no other dataset's", async () => {
    const requestId = seedReviewed([ETHICS]);
    await withMailCapture(async () => {
      await recommendEthicsAtApproval(env(), argsOf(requestId));
    });
    db.run("INSERT INTO ethics_recommendations (dataset_id, request_id) VALUES ('nm000494', 1)");
    const result = await deleteDatasetCascade(realD1(db), env(), DATASET, { skipS3: true });
    expect(result.steps.d1.success).toBe(true);
    expect(told()).toBeNull();
    expect(db.query("SELECT dataset_id FROM ethics_recommendations").all()).toEqual([
      { dataset_id: "nm000494" },
    ]);
  });

  test("resetting nm099999 removes its recommendation, so the recreated repository is told again", async () => {
    db.run(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, visibility)
       VALUES ('nm099999', 'E2E Test Dataset', ?, 'nemarDatasets/nm099999', 'private')`,
      [adminId],
    );
    db.run("INSERT INTO ethics_recommendations (dataset_id, request_id) VALUES ('nm099999', 1)");
    const res = await app.request(
      "/admin/datasets/nm099999/reset",
      { method: "POST", headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
      env(),
    );
    expect(res.status).toBeLessThan(600);
    expect(
      db.query("SELECT 1 FROM ethics_recommendations WHERE dataset_id = 'nm099999'").get(),
    ).toBeNull();
  });
});

function argsOf(requestId: number): EthicsRecommendationArgs {
  return {
    requestId,
    datasetId: DATASET,
    repoName: DATASET,
    pat: "ghp_ethics_recommendation_test",
    owner: { email: OWNER_EMAIL },
    approverId: adminId,
  };
}
