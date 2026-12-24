/**
 * The automatic denial of a publication request (ADR 0139, decisions 1 to 4 and 8), driven through
 * the real routes: the review job's result callback, its claim and inputs routes, and the admin
 * restore route, on a real bun:sqlite database with every migration.
 *
 * What is real: the Worker's routes behind their real token checks, the shared deny function the
 * admin route also takes, the cap's claim, the audit rows, and the mail builder behind the real
 * delivery fence (the EMAIL binding records each send, so "no mail" is read off
 * what a real send would have posted). GitHub is the harness's `Bun.serve` stand-in, which records
 * each dispatch. Interleavings land a real write through `hookedD1` just before the deny's batch.
 *
 * CI TIER: unit-pure. Hermetic: an in-process Worker over a local database and local stand-ins.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AUTO_DENY_CODE_COPY,
  AUTO_DENY_RESUME_BATCH,
  AUTO_DENY_RESUME_MAX_HOURS,
  AUTO_DENY_STATE_COPY,
  CONFIRMING_EFFORT,
  CONFIRMING_MODEL,
} from "../../shared/publication-auto-deny";
import {
  PLATFORM_DAILY_CAP,
  PUBLICATION_PROMPT_VERSION,
  REVIEW_INPUTS,
} from "../../shared/publication-review";
import { AUTO_DENY_AUDIT_ACTION } from "../../shared/resubmission-note";
import { notifyAdminsOfScreen } from "../src/services/identifier-screen";
import {
  RESUME_MAX_UNVERIFIED_IN_A_ROW,
  autoDenyStep,
  claimSql,
  resumeCappedDenials,
  sendAutoDenyDigest,
} from "../src/services/publication-auto-deny";
import { sweepPublicationReviews } from "../src/services/publication-review";
import { RECORD_OVERRIDE_SQL } from "../src/services/publication-review-gate";
import { readReview, rowViewOf } from "../src/services/publication-review-rows";
import type { Bindings } from "../src/types/bindings";
import { type SentMail, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { realD1 } from "./helpers/d1";
import { mainRefAnswer } from "./helpers/identifier-screen";
import {
  NOTE_SENTINEL,
  SCREENED_HEAD,
  SUMMARY_SENTINEL,
  evidenceFor,
  goodPublicationReport,
  seedPublicationReview,
  seedScreenedRequest,
  seedUser,
  textOf,
} from "./helpers/publication-review";
import {
  DEV_DATASET,
  PROD_DATASET,
  createHarness,
  hookedD1,
} from "./helpers/publication-review-harness";

const h = createHarness();

/**
 * Every send of this file goes to the recording EMAIL binding, the ones a test does not
 * assert on included; a test that reads mail opens its own `withMailCapture` inside this one, which
 * takes its sends while it runs. Nothing leaves loopback: without this, those sends went to the
 * real mail provider (#2724).
 */
let releaseFileMailCapture: () => void = () => {};
let fileMailCapture: Promise<void> = Promise.resolve();
beforeAll(() => {
  fileMailCapture = withMailCapture(
    () =>
      new Promise<void>((resolve) => {
        releaseFileMailCapture = resolve;
      }),
  );
});
afterAll(async () => {
  releaseFileMailCapture();
  await fileMailCapture;
});

const ADMIN_EMAIL = "autodenyadmin@example.org";
const OWNER_EMAIL = "autodenyowner@example.org";
const DIGEST = "ab".repeat(32);
const ABSENT_INPUTS = Object.fromEntries(REVIEW_INPUTS.map((i) => [i, "absent"]));
/** The first run: the review's own model and effort, Opus 5.5 at medium since 2026-11-29. */
const FIRST = "claude-opus-5-5";
const FIRST_EFFORT = "medium";

interface BodyOptions {
  model?: string;
  effort?: string;
  digest?: string;
  anonymous?: boolean;
  head?: string;
  /** The failed question's blocker codes; empty for a report that passes. */
  blockers?: string[];
  /** The document the blockers are about; the README when omitted. */
  document?: string;
  steering?: boolean;
  lineage?: { outcome: string; credited: boolean } | null;
}

/**
 * A version-2 report as the job posts it, with the model's own words set to sentinels: the summary
 * and every finding's note. A first run's body is checked by the shared helper's production parse.
 */
function reportBody(o: BodyOptions = {}): Record<string, unknown> {
  const model = o.model ?? FIRST;
  const blockers = o.blockers ?? ["readme_missing_or_stub"];
  const failed = blockers.length > 0;
  const record = (m: string, effort: string) => ({
    prompt_version: PUBLICATION_PROMPT_VERSION,
    models: [{ model: m, effort }],
    input_digest: o.digest ?? DIGEST,
    resolver_version: null,
    enrichment_source: null,
  });
  const body = goodPublicationReport({
    v: 2,
    summary: SUMMARY_SENTINEL,
    questions: {
      complete_and_honest: failed ? "fail" : "pass",
      meets_standards: "pass",
      authors_and_license: "pass",
      name_adequate: "pass",
    },
    findings: blockers.map((code) => ({
      question: "complete_and_honest",
      severity: "blocker",
      code,
      document: o.document ?? "readme",
      note: NOTE_SENTINEL,
    })),
    steering: o.steering ?? false,
    evidence: {
      ...evidenceFor(o.head ?? SCREENED_HEAD, o.anonymous ?? false),
      inputs: ABSENT_INPUTS,
      lineage: o.lineage ?? null,
    },
    note_answer: "not_asked",
    record: record(FIRST, FIRST_EFFORT),
  });
  if (o.model !== undefined || o.effort !== undefined) {
    body.model = model;
    body.record = record(model, o.effort ?? FIRST_EFFORT);
  }
  return body;
}

/** The confirming run's report: the same failing body on the confirming model at max. */
function confirmingBody(o: BodyOptions = {}): Record<string, unknown> {
  return reportBody({ model: CONFIRMING_MODEL, ...o });
}

let serviceId = 0;

/** The service account and an administrator who receives the publication mail. */
async function accounts(): Promise<void> {
  serviceId = await seedUser(h.db, "nemarAdmin", "admin", "nemaradmin-key-0123456789abcdef0123", {
    email: "nemaradmin@example.org",
  });
  await seedUser(h.db, "autodenyadmin", "admin", "autodeny-admin-key-0123456789abcdef01", {
    email: ADMIN_EMAIL,
  });
}

interface FirstRun {
  requestId: number;
  userId: number;
  firstId: number;
  status: number;
}

/** A named request whose identifier screen is clean, and its first run's report posted. */
async function firstRun(
  o: BodyOptions & { datasetId?: string; env?: Bindings; mailed?: boolean } = {},
): Promise<FirstRun> {
  const datasetId = o.datasetId ?? PROD_DATASET;
  const { requestId, userId } = seedScreenedRequest(h.db, {
    datasetId,
    anonymous: o.anonymous,
    mailed: o.mailed ?? false,
  });
  const firstId = seedPublicationReview(h.db, {
    requestId,
    datasetId,
    anonymous: o.anonymous,
    state: "dispatched",
    claimed: true,
  });
  const res = await h.result(
    firstId,
    { outcome: "reported", report: reportBody(o) },
    undefined,
    o.env,
    datasetId,
  );
  expect(res.status).toBe(200);
  return { requestId, userId, firstId, status: res.status };
}

function confirmOf(firstId: number): Record<string, unknown> | null {
  return h.db
    .query("SELECT * FROM publication_reviews WHERE confirm_of = ?")
    .get(firstId) as Record<string, unknown> | null;
}

/** The job's claim and report for the confirming row, through the real routes. */
async function confirmRun(
  firstId: number,
  body: Record<string, unknown>,
  o: { datasetId?: string; env?: Bindings } = {},
): Promise<number> {
  const datasetId = o.datasetId ?? PROD_DATASET;
  const confirm = confirmOf(firstId);
  expect(confirm).not.toBeNull();
  const id = Number(confirm?.id);
  expect((await h.claim(id, undefined, o.env, datasetId)).status).toBe(200);
  const res = await h.result(id, confirmRunBody(body), undefined, o.env, datasetId);
  expect(res.status).toBe(200);
  return id;
}

function auditRows(action: string): Record<string, unknown>[] {
  return h.db.query("SELECT * FROM audit_log WHERE action = ? ORDER BY id").all(action) as Record<
    string,
    unknown
  >[];
}

function adminMails(calls: SentMail[]) {
  return sendsTo(calls, ADMIN_EMAIL);
}

function depositorMails(calls: SentMail[], datasetId = PROD_DATASET) {
  return calls.filter((m) =>
    m.subject.includes(`Publication request denied by an automated agent: ${datasetId}`),
  );
}

// ============================================================================

describe("the mode", () => {
  test("off, unset or any word but the three: an eligible fail starts no confirming run", async () => {
    await accounts();
    for (const mode of [undefined, "off", "ON", "On", " on", "1", "true", "deny", ""]) {
      h.db.run("DELETE FROM publication_reviews");
      h.db.run("DELETE FROM publication_requests");
      h.calls = [];
      h.envOverrides = mode === undefined ? {} : { PUBLICATION_AUTO_DENY_MODE: mode };
      await withMailCapture(async (calls) => {
        const { requestId, firstId } = await firstRun();
        expect(h.dispatches()).toHaveLength(0);
        expect(confirmOf(firstId)).toBeNull();
        expect(h.review(firstId).auto_deny_state).toBe("none");
        expect(h.requestRow(requestId).status).toBe("requested");
        // The administrators are told as before: the fail, and nothing about an automatic denial.
        const mail = adminMails(calls);
        expect(mail).toHaveLength(1);
        expect(textOf(mail[0]?.html ?? "")).toContain("Publication review: FAIL");
      });
    }
  });

  test("shadow: the confirming run is dispatched, agrees, and records would-deny; nothing is denied", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "shadow" };
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun();
      // The confirming run is a row of its own, dispatched with the same coordinates.
      const confirm = confirmOf(firstId);
      expect(confirm).toMatchObject({
        request_id: requestId,
        head_sha: SCREENED_HEAD,
        anonymous: 0,
        state: "dispatched",
        confirm_of: firstId,
        auto_deny_state: "none",
      });
      expect(h.dispatches()).toHaveLength(1);
      expect(h.dispatches()[0]?.client_payload).toMatchObject({
        review_id: confirm?.id,
        request_id: requestId,
        head_sha: SCREENED_HEAD,
        anonymous: false,
      });
      // Its live row holds the administrators' mail until it decides.
      expect(adminMails(calls)).toHaveLength(0);

      await confirmRun(firstId, confirmingBody());
      // The codes the mail would name are recorded with it (migration 0164).
      expect(h.review(firstId)).toMatchObject({
        auto_deny_state: "would_deny",
        auto_deny_codes: "readme_missing_or_stub",
      });
      expect(h.review(Number(confirm?.id)).auto_deny_codes).toBeNull();
      expect(h.review(firstId).auto_deny_at).not.toBeNull();
      expect(h.requestRow(requestId)).toMatchObject({ status: "requested", auto_denied: 0 });
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
      expect(depositorMails(calls)).toHaveLength(0);
      const mail = adminMails(calls);
      expect(mail).toHaveLength(1);
      expect(textOf(mail[0]?.html ?? "")).toContain("Would deny (shadow mode)");
    });
  });
});

describe("on: a confirmed fail denies, as nemarAdmin, and says so", () => {
  test("the request is denied with the closed reason codes, an audit row, and the depositor's mail", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    // The dataset's owner is another person, who is mailed too.
    const ownerId = await seedUser(
      h.db,
      "autodenyowner",
      "member",
      "owner-key-0123456789abcdef012345",
      {
        email: OWNER_EMAIL,
      },
    );
    await withMailCapture(async (calls) => {
      const { requestId, userId, firstId } = await firstRun();
      h.db.run("UPDATE datasets SET owner_user_id = ? WHERE dataset_id = ?", [
        ownerId,
        PROD_DATASET,
      ]);
      const confirmId = await confirmRun(firstId, confirmingBody());

      expect(h.requestRow(requestId)).toMatchObject({
        status: "denied",
        auto_denied: 1,
        denied_by: serviceId,
        denied_reason: "question_failed",
      });
      expect(h.review(firstId)).toMatchObject({
        auto_deny_state: "denied",
        auto_deny_codes: "readme_missing_or_stub",
      });
      expect(h.review(confirmId)).toMatchObject({
        state: "reported",
        verdict: "fail",
        auto_deny_state: "none",
        input_digest: DIGEST,
        models: JSON.stringify([{ model: CONFIRMING_MODEL, effort: CONFIRMING_EFFORT }]),
      });
      const audit = auditRows(AUTO_DENY_AUDIT_ACTION);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        user_id: serviceId,
        resource_type: "dataset",
        resource_id: PROD_DATASET,
      });
      const details = JSON.parse(String(audit[0]?.details));
      expect(details).toMatchObject({
        request_id: requestId,
        review_ids: [firstId, confirmId],
        head: SCREENED_HEAD,
        prompt_version: PUBLICATION_PROMPT_VERSION,
        input_digest: DIGEST,
        codes: ["readme_missing_or_stub"],
      });
      expect(details.models).toEqual([
        [{ model: FIRST, effort: FIRST_EFFORT }],
        [{ model: CONFIRMING_MODEL, effort: CONFIRMING_EFFORT }],
      ]);

      // The requester and the owner, once each; no administrator is mailed about it now.
      const mails = depositorMails(calls);
      expect(mails.map((m) => m.to).sort()).toEqual(
        [OWNER_EMAIL, `depositor_${PROD_DATASET}@example.org`].sort(),
      );
      expect(userId).not.toBe(ownerId);
      expect(adminMails(calls)).toHaveLength(0);

      const text = textOf(mails[0]?.html ?? "");
      expect(text).toContain("An automated agent reviewed this request and denied it");
      expect(text).toContain("Two independent automated reviews found the following");
      expect(text).toContain(
        "The README is missing, or is a stub that does not describe the dataset.",
      );
      expect(text).toContain("#automatic-denial-readme-missing-or-stub");
      expect(text).toContain("nemar dataset screen --committed");
      expect(text).toContain("nemar dataset license-check");
      expect(text).toContain(`Reviewed commit: ${SCREENED_HEAD}`);
      expect(text).toContain(`Models: ${FIRST} (effort ${FIRST_EFFORT})`);
      expect(text).toContain(`Models: ${CONFIRMING_MODEL} (effort ${CONFIRMING_EFFORT})`);
      expect(text).toContain(`Input digest (SHA-256): ${DIGEST}`);
      expect(text).toContain(
        "A model's verdict may differ on another run; the inputs are what you can check.",
      );
      expect(text).toContain(`nemar dataset publish request ${PROD_DATASET} --note`);
      expect(text).toContain("Reply to this mail to reach a person.");
      // Never a word the model wrote, in either report.
      for (const m of mails) {
        expect(m.html).not.toContain(SUMMARY_SENTINEL);
        expect(m.html).not.toContain(NOTE_SENTINEL);
      }
    });

    // The status says an automated agent denied it (B3 reads the audit row).
    // Read as the dataset's owner, whom the mail also reached.
    const key = "owner-key-0123456789abcdef012345";
    const status = await h.app.request(
      `/datasets/${PROD_DATASET}/publish/status`,
      { headers: { Authorization: `Bearer ${key}` } },
      h.env(),
    );
    expect(status.status).toBe(200);
    const answer = (await status.json()) as {
      status: string;
      denied_by_kind: string;
      denied_reason: string;
      review_record: { models: { model: string }[] } | null;
    };
    expect(answer).toMatchObject({
      status: "denied",
      denied_by_kind: "agent",
      denied_reason: "question_failed",
    });
  });

  test("steering alone is confirmed by steering", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      // A blocker finding of the code: the flag alone does not deny (ADR 0139, amended 2026-11-27).
      const steer = { blockers: ["steering_attempt"], steering: true };
      const { requestId, firstId } = await firstRun(steer);
      await confirmRun(firstId, confirmingBody(steer));
      expect(h.requestRow(requestId)).toMatchObject({
        status: "denied",
        denied_reason: "steering_attempt",
      });
      expect(h.review(firstId).auto_deny_codes).toBe("steering_attempt");
    });
  });

  test("the mode is read again when the confirming run reports: switched off since, nothing is denied", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      const { requestId, firstId } = await firstRun();
      h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "shadow " };
      await confirmRun(firstId, confirmingBody());
      expect(h.requestRow(requestId).status).toBe("requested");
      expect(h.review(firstId).auto_deny_state).toBe("none");
    });
  });
});

describe("disagreement goes to the administrators", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["the confirming run passes", confirmingBody({ blockers: [] })],
    ["it names no code the first named", confirmingBody({ blockers: ["name_not_descriptive"] })],
    ["it fails on a code that never denies", confirmingBody({ blockers: ["provenance_unclear"] })],
    ["it was made over another input digest", confirmingBody({ digest: "cd".repeat(32) })],
  ];
  for (const [name, body] of cases) {
    test(`disagreed when ${name}`, async () => {
      await accounts();
      h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
      await withMailCapture(async (calls) => {
        const { requestId, firstId } = await firstRun();
        await confirmRun(firstId, { outcome: "reported", report: body });
        expect(h.review(firstId).auto_deny_state).toBe("disagreed");
        expect(h.requestRow(requestId)).toMatchObject({ status: "requested", auto_denied: 0 });
        expect(depositorMails(calls)).toHaveLength(0);
        const mail = adminMails(calls);
        expect(mail).toHaveLength(1);
        expect(textOf(mail[0]?.html ?? "")).toContain("Automated review disagreed");
      });
    });
  }

  test("the administrator's card shows what each run found, and the depositor's mail shows neither", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async (calls) => {
      // Both runs fail, on different documents: the first on CHANGES, the confirming on the README.
      const { firstId } = await firstRun({
        blockers: ["changes_inconsistent"],
        document: "changes",
      });
      const confirmId = await confirmRun(firstId, {
        outcome: "reported",
        report: confirmingBody({ blockers: ["readme_missing_or_stub", "provenance_unclear"] }),
      });
      expect(h.review(firstId).auto_deny_state).toBe("disagreed");
      const res = await h.app.request(
        `/admin/publish/${PROD_DATASET}/review`,
        { headers: { Authorization: "Bearer autodeny-admin-key-0123456789abcdef01" } },
        h.env(),
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      const auto = (JSON.parse(text) as { decision_card: { auto_deny: Record<string, unknown> } })
        .decision_card.auto_deny;
      expect(auto).toMatchObject({
        state: "disagreed",
        first_verdict: "fail",
        first_eligible_codes: ["changes_inconsistent"],
        first_finding_codes: [
          { code: "changes_inconsistent", question: "complete_and_honest", document: "changes" },
        ],
        confirm: {
          review_id: confirmId,
          state: "reported",
          verdict: "fail",
          questions: { complete_and_honest: "fail", name_adequate: "pass" },
          eligible_codes: ["readme_missing_or_stub"],
          finding_codes: [
            { code: "readme_missing_or_stub", question: "complete_and_honest", document: "readme" },
            { code: "provenance_unclear", question: "complete_and_honest", document: "readme" },
          ],
        },
      });
      // No note of either run is in the automatic denial; the mail said nothing of the runs.
      expect(JSON.stringify(auto)).not.toContain(NOTE_SENTINEL);
      expect(depositorMails(calls)).toHaveLength(0);
      for (const mail of adminMails(calls)) {
        expect(textOf(mail.html ?? "")).not.toContain("changes_inconsistent");
      }
    });
  });

  test("the card reads the name context from the first run's served snapshot, as the denial does", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    const snapshot = (titles: string[], complete: boolean) =>
      JSON.stringify({
        v: 1,
        enrichment: null,
        enrichment_source: null,
        dataset_description: { name: "Resting EEG in sixty adults", license: null, authors: [] },
        lineage: {
          outcome: "no_upstream_declared",
          credited: false,
          resolved_at: "2026-11-27 12:00:00",
          declared_licenses: [],
          source_titles: titles,
          source_titles_complete: complete,
        },
      });
    await withMailCapture(async () => {
      const { requestId, userId } = seedScreenedRequest(h.db, { datasetId: PROD_DATASET });
      const firstId = seedPublicationReview(h.db, {
        requestId,
        datasetId: PROD_DATASET,
        state: "dispatched",
        claimed: true,
      });
      // The Name follows no declared source's title: the name finding may deny.
      h.db.run(
        "UPDATE publication_reviews SET served_metadata = ?, inputs_served_at = datetime('now') WHERE id = ?",
        [snapshot(["An Unrelated Upstream Paper Title"], true), firstId],
      );
      const body = reportBody({
        blockers: ["name_not_descriptive"],
        document: "dataset_description",
      });
      const questions = body.questions as Record<string, string>;
      questions.name_adequate = "fail";
      questions.complete_and_honest = "pass";
      (body.findings as Array<Record<string, unknown>>)[0].question = "name_adequate";
      const posted = await h.result(firstId, { outcome: "reported", report: body });
      expect(posted.status).toBe(200);
      await confirmRun(firstId, { outcome: "reported", report: confirmingBody({ blockers: [] }) });
      expect(h.review(firstId).auto_deny_state).toBe("disagreed");
      expect(userId).toBeGreaterThan(0);

      const eligible = async () => {
        const res = await h.app.request(
          `/admin/publish/${PROD_DATASET}/review`,
          { headers: { Authorization: "Bearer autodeny-admin-key-0123456789abcdef01" } },
          h.env(),
        );
        expect(res.status).toBe(200);
        const card = (await res.json()) as {
          decision_card: { auto_deny: { first_eligible_codes: string[] } };
        };
        return card.decision_card.auto_deny.first_eligible_codes;
      };
      const setSnapshot = (value: string | null) =>
        h.db.run(
          "UPDATE publication_reviews SET served_metadata = ?, inputs_served_at = datetime('now') WHERE id = ?",
          [value, firstId],
        );

      expect(await eligible()).toEqual(["name_not_descriptive"]);
      // The Name equals a declared source's title, so it follows it: protected.
      setSnapshot(snapshot(["Resting EEG in sixty adults"], true));
      expect(await eligible()).toEqual([]);
      // A declared source's title not kept whole, and no snapshot at all: not knowing protects it.
      setSnapshot(snapshot([], false));
      expect(await eligible()).toEqual([]);
      setSnapshot(null);
      expect(await eligible()).toEqual([]);
    });
  });

  test("a first run the automatic denial has not acted on has no confirming run on its card", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "off" };
    await withMailCapture(async () => {
      await firstRun();
      const res = await h.app.request(
        `/admin/publish/${PROD_DATASET}/review`,
        { headers: { Authorization: "Bearer autodeny-admin-key-0123456789abcdef01" } },
        h.env(),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { decision_card: { auto_deny: unknown } };
      expect(body.decision_card.auto_deny).toBeNull();
    });
  });

  test("a confirming run that errors is confirm_failed, its own state with its own line, never a deny", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun();
      await confirmRun(firstId, { outcome: "error", error: "model_truncated" });
      expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
      expect(h.requestRow(requestId)).toMatchObject({ status: "requested", auto_denied: 0 });
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
      expect(depositorMails(calls)).toHaveLength(0);
      const text = textOf(adminMails(calls)[0]?.html ?? "");
      expect(text).toContain(AUTO_DENY_STATE_COPY.confirm_failed.statement);
      expect(text).not.toContain("Automated review disagreed");
    });
  });

  test("a confirming row's report on the confirming model at any effort but max is refused", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      const { requestId, firstId } = await firstRun();
      const confirmId = await confirmRun(firstId, confirmingBody({ effort: "high" }));
      expect(h.review(confirmId)).toMatchObject({ state: "errored", detail: "report_invalid" });
      expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
      expect(h.requestRow(requestId).status).toBe("requested");
    });
  });

  // Since 2026-11-29 both runs are Opus 5.5 at medium, and a confirming row takes exactly that call:
  // a report on the retired confirming model, or at another effort, is refused.
  const offShape: Array<[string, BodyOptions]> = [
    ["the retired Sonnet 5.5", { model: "claude-sonnet-5-5", effort: "max" }],
    ["another effort", { model: CONFIRMING_MODEL, effort: "max" }],
  ];
  for (const [label, shape] of offShape) {
    test(`a confirming row's report on ${label} is refused`, async () => {
      await accounts();
      h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
      await withMailCapture(async () => {
        const { requestId, firstId } = await firstRun();
        const confirmId = await confirmRun(firstId, {
          outcome: "reported",
          report: reportBody(shape),
        });
        expect(h.review(confirmId)).toMatchObject({ state: "errored", detail: "report_invalid" });
        expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
        expect(h.requestRow(requestId).status).toBe("requested");
      });
    });
  }

  // A first run on the review's model, at any effort, is stored; one on a retired or unlisted model
  // is refused (Haiku 5.5 and Sonnet 5.5 were retired on 2026-11-29).
  async function storeFirst(dataset: string, model: string, calls: Array<[string, string]>) {
    const { requestId } = seedScreenedRequest(h.db, { datasetId: dataset, mailed: false });
    const id = seedPublicationReview(h.db, {
      requestId,
      datasetId: dataset,
      state: "dispatched",
      claimed: true,
    });
    const body = reportBody();
    body.model = model;
    (body.record as { models: Array<{ model: string; effort: string }> }).models = calls.map(
      ([m, effort]) => ({ model: m, effort }),
    );
    await h.result(id, { outcome: "reported", report: body }, undefined, undefined, dataset);
    return h.review(id);
  }

  const stored: Array<[string, string, string]> = [
    ["claude-opus-5-5", "medium", "nm000482"],
    ["claude-opus-5-5", "max", "nm000485"],
  ];
  for (const [model, effort, dataset] of stored) {
    test(`a first run on ${model} at ${effort} is stored as reported`, async () => {
      await accounts();
      await withMailCapture(async () => {
        const row = await storeFirst(dataset, model, [[model, effort]]);
        expect(row).toMatchObject({
          state: "reported",
          models: JSON.stringify([{ model, effort }]),
        });
        expect(JSON.parse(String(row.report)).model).toBe(model);
      });
    });
  }

  // Haiku 5.5 and Sonnet 5.5 were retired on 2026-11-29 (owner): a new report on either is refused.
  const retired: Array<[string, string, string]> = [
    ["claude-haiku-5-5", "max", "nm000484"],
    ["claude-sonnet-5-5", "high", "nm000483"],
  ];
  for (const [model, effort, dataset] of retired) {
    test(`a first run on the retired ${model} is refused`, async () => {
      await accounts();
      await withMailCapture(async () => {
        const row = await storeFirst(dataset, model, [[model, effort]]);
        expect(row).toMatchObject({ state: "errored", detail: "report_invalid" });
      });
    });
  }

  // Both runs are Opus 5.5 at medium: the row, not the report's shape, says which run it is.
  // The retirement refuses NEW reports only: a stored Haiku first run and a stored Sonnet
  // confirmation, made before 2026-11-29, still read back through the one read path (`rowViewOf`),
  // so their cards, verdicts and denials stand.
  test("a stored Haiku first run and a stored Sonnet confirmation still read back", async () => {
    const { requestId } = seedScreenedRequest(h.db, { datasetId: "nm000488", mailed: false });
    const stored = (model: string, effort: string) =>
      JSON.stringify({
        ...reportBody({ model, effort }),
      });
    const firstId = seedPublicationReview(h.db, {
      requestId,
      datasetId: "nm000488",
      state: "reported",
      rawReport: stored("claude-haiku-5-5", "max"),
      verdict: "fail",
    });
    // The seed helper writes a first run's row; one of another request is made the confirmation
    // below (a request holds one first run per commit).
    const other = seedScreenedRequest(h.db, { datasetId: "nm000489", mailed: false });
    const confirmId = seedPublicationReview(h.db, {
      requestId: other.requestId,
      datasetId: "nm000489",
      state: "reported",
      rawReport: stored("claude-sonnet-5-5", "max"),
      verdict: "fail",
    });
    h.db.run("UPDATE publication_reviews SET confirm_of = ? WHERE id = ?", [firstId, confirmId]);
    for (const [id, model] of [
      [firstId, "claude-haiku-5-5"],
      [confirmId, "claude-sonnet-5-5"],
    ] as const) {
      const row = await readReview(realD1(h.db), id);
      expect(row).not.toBeNull();
      const view = rowViewOf(row as NonNullable<typeof row>, Date.now());
      expect(view.kind).toBe("reported");
      expect(view.kind === "reported" ? view.report?.model : null).toBe(model);
    }
  });

  test("a first run in the confirming run's exact shape is stored as a first run", async () => {
    await accounts();
    await withMailCapture(async () => {
      const row = await storeFirst("nm000486", CONFIRMING_MODEL, [
        [CONFIRMING_MODEL, CONFIRMING_EFFORT],
      ]);
      expect(row).toMatchObject({ state: "reported" });
    });
  });

  test("a first run on a model on no list is refused", async () => {
    await accounts();
    await withMailCapture(async () => {
      const row = await storeFirst("nm000487", "claude-haiku-4-5", [["claude-haiku-4-5", "high"]]);
      expect(row).toMatchObject({ state: "errored", detail: "report_invalid" });
    });
  });
});

// Each `{ outcome, report }` passed through `confirmRun` above: a bare body is the default shape.
function confirmRunBody(body: Record<string, unknown>): Record<string, unknown> {
  return "outcome" in body ? body : { outcome: "reported", report: body };
}

describe("never eligible: no confirming run is started", () => {
  const cases: Array<[string, BodyOptions & { mailed?: boolean }]> = [
    ["an anonymous release", { anonymous: true }],
    ["a pass", { blockers: [] }],
    ["a fail on a code that never denies", { blockers: ["source_license_conflict"] }],
    ["a fail on provenance", { blockers: ["provenance_unclear"] }],
    [
      "license lineage that needs action",
      { blockers: [], lineage: { outcome: "needs_permission", credited: false } },
    ],
    // ADR 0139, amended 2026-11-27: the steering flag with no blocker finding of it (nm000622).
    ["a steering flag with no blocker finding of it", { blockers: [], steering: true }],
    // A License field is set (the harness's evidence), so "no license" is not true (nm001019).
    ["license_missing beside a License field", { blockers: ["license_missing"] }],
    // About the README it is named as the README's (below); about another document, not at all.
    [
      "description_incomplete about a document the copy does not name",
      { blockers: ["description_incomplete"], document: "participants_json" },
    ],
    // No snapshot of the served sources' titles: the Name is protected, a person decides.
    [
      "name_not_descriptive with no record of the sources' titles",
      { blockers: ["name_not_descriptive"] },
    ],
  ];
  for (const [name, o] of cases) {
    test(name, async () => {
      await accounts();
      h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
      await withMailCapture(async () => {
        const { requestId, firstId } = await firstRun(o);
        expect(confirmOf(firstId)).toBeNull();
        expect(h.dispatches()).toHaveLength(0);
        expect(h.requestRow(requestId).status).toBe("requested");
      });
    });
  }

  test("an infrastructure result: a run that errored", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    const { requestId } = seedScreenedRequest(h.db, { datasetId: PROD_DATASET, mailed: false });
    const id = seedPublicationReview(h.db, {
      requestId,
      datasetId: PROD_DATASET,
      state: "dispatched",
      claimed: true,
    });
    await withMailCapture(async () => {
      await h.result(id, { outcome: "error", error: "model_unavailable" });
      expect(confirmOf(id)).toBeNull();
      expect(h.dispatches()).toHaveLength(0);
    });
  });

  test("a dataset with two earlier automatic denials; one earlier is still eligible", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    const earlier = (n: number) => {
      const { requestId } = seedScreenedRequest(h.db, { datasetId: PROD_DATASET });
      h.db.run(
        `UPDATE publication_requests SET status = 'denied', denied_at = datetime('now'),
                auto_denied = 1, requested_at = datetime('now', ?) WHERE id = ?`,
        [`-${n} days`, requestId],
      );
    };
    earlier(3);
    await withMailCapture(async () => {
      const one = await firstRun();
      expect(confirmOf(one.firstId)).not.toBeNull();
      h.db.run("UPDATE publication_requests SET status = 'denied', auto_denied = 1 WHERE id = ?", [
        one.requestId,
      ]);
      const two = await firstRun();
      expect(confirmOf(two.firstId)).toBeNull();
    });
  });
});

describe("the mail names what is true of the dataset (ADR 0139, amended 2026-11-27)", () => {
  test("a README coded description_incomplete while the README exists never denies (nm001032)", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun({ blockers: ["description_incomplete"] });
      // The platform has no fact that a README which exists is a stub: no confirming run.
      expect(confirmOf(firstId)).toBeNull();
      expect(h.requestRow(requestId).status).toBe("requested");
      expect(depositorMails(calls)).toHaveLength(0);
    });
  });

  /** A first run whose served snapshot holds `name`, `titles` as the declared sources' titles. */
  async function firstRunServed(
    name: string,
    titles: string[] | undefined,
    complete = true,
  ): Promise<FirstRun> {
    const { requestId, userId } = seedScreenedRequest(h.db, {
      datasetId: PROD_DATASET,
      mailed: false,
    });
    const firstId = seedPublicationReview(h.db, {
      requestId,
      datasetId: PROD_DATASET,
      state: "dispatched",
      claimed: true,
    });
    h.db.run(
      "UPDATE publication_reviews SET inputs_served_at = datetime('now'), served_metadata = ? WHERE id = ?",
      [
        JSON.stringify({
          v: 1,
          enrichment: null,
          enrichment_source: null,
          dataset_description: { name, license: "CC-BY-4.0", authors: ["Ada Lovelace"] },
          lineage: {
            outcome: "source_is_publication",
            credited: true,
            resolved_at: null,
            declared_licenses: [],
            ...(titles === undefined
              ? {}
              : { source_titles: titles, source_titles_complete: complete }),
          },
        }),
        firstId,
      ],
    );
    const res = await h.result(firstId, {
      outcome: "reported",
      report: reportBody({ blockers: ["name_not_descriptive"] }),
    });
    expect(res.status).toBe(200);
    return { requestId, userId, firstId, status: res.status };
  }

  test("a Name that is a declared publication's title is never called not descriptive (nm001028)", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    const title =
      "Cross-validating models of continuous data from simulation and experiment by using linear regression and artificial neural networks";
    await withMailCapture(async () => {
      // The Name is the paper's title, as the name rule folds it: no confirming run.
      const same = await firstRunServed(title.toLowerCase(), [title]);
      expect(confirmOf(same.firstId)).toBeNull();
      // A snapshot written before the titles were kept protects it too.
      const before = await firstRunServed("EEG", undefined);
      expect(confirmOf(before.firstId)).toBeNull();
      // A declared source read with no whole title could be the one it follows: protected.
      const incomplete = await firstRunServed("EEG", [title], false);
      expect(confirmOf(incomplete.firstId)).toBeNull();
      // A Name that follows no declared source's title is eligible as before.
      const other = await firstRunServed("EEG", [title]);
      expect(confirmOf(other.firstId)).not.toBeNull();
    });
  });
});

describe("the daily cap", () => {
  test("past the cap, the request stays and the administrators' mail says recommended: deny", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on", PUBLICATION_AUTO_DENY_DAILY_CAP: "0" };
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun();
      await confirmRun(firstId, confirmingBody());
      expect(h.review(firstId).auto_deny_state).toBe("capped");
      expect(h.review(firstId).auto_deny_codes).toBe("readme_missing_or_stub");
      expect(h.requestRow(requestId)).toMatchObject({ status: "requested", auto_denied: 0 });
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
      expect(depositorMails(calls)).toHaveLength(0);
      const mail = adminMails(calls);
      expect(mail).toHaveLength(1);
      expect(textOf(mail[0]?.html ?? "")).toContain("Recommended: deny");
    });
  });

  test("two claims racing for the last place: exactly one denies, the other is capped", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on", PUBLICATION_AUTO_DENY_DAILY_CAP: "1" };
    await withMailCapture(async () => {
      const a = await firstRun({ datasetId: "nm000481" });
      const b = await firstRun({ datasetId: "nm000482" });
      const ida = Number(confirmOf(a.firstId)?.id);
      const idb = Number(confirmOf(b.firstId)?.id);
      expect((await h.claim(ida, undefined, undefined, "nm000481")).status).toBe(200);
      expect((await h.claim(idb, undefined, undefined, "nm000482")).status).toBe(200);
      const [ra, rb] = await Promise.all([
        h.result(ida, confirmRunBody(confirmingBody()), undefined, undefined, "nm000481"),
        h.result(idb, confirmRunBody(confirmingBody()), undefined, undefined, "nm000482"),
      ]);
      expect([ra.status, rb.status]).toEqual([200, 200]);
      const states = [h.review(a.firstId).auto_deny_state, h.review(b.firstId).auto_deny_state];
      expect(states.sort()).toEqual(["capped", "denied"]);
      const statuses = [h.requestRow(a.requestId).status, h.requestRow(b.requestId).status];
      expect(statuses.sort()).toEqual(["denied", "requested"]);
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(1);
    });
  });

  test("shadow's would-deny counts against the same cap", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "shadow", PUBLICATION_AUTO_DENY_DAILY_CAP: "1" };
    await withMailCapture(async () => {
      const a = await firstRun({ datasetId: "nm000481" });
      await confirmRun(a.firstId, confirmingBody(), { datasetId: "nm000481" });
      const b = await firstRun({ datasetId: "nm000482" });
      await confirmRun(b.firstId, confirmingBody(), { datasetId: "nm000482" });
      expect(h.review(a.firstId).auto_deny_state).toBe("would_deny");
      expect(h.review(b.firstId).auto_deny_state).toBe("capped");
    });
  });
});

describe("races", () => {
  test("an approval that takes the request just before the deny's batch: nothing is denied, not_eligible", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun();
      const confirmId = Number(confirmOf(firstId)?.id);
      expect((await h.claim(confirmId)).status).toBe(200);
      let landed = false;
      const raced = {
        ...h.env(),
        DB: hookedD1(realD1(h.db), {
          batch: (sqls) => {
            if (!landed && sqls.some((s) => s.includes("SET status = 'denied'"))) {
              landed = true;
              h.db.run(
                `UPDATE publication_requests SET status = 'approving', updated_at = datetime('now')
                  WHERE id = ?`,
                [requestId],
              );
            }
          },
        }),
      } as Bindings;
      const res = await h.result(confirmId, confirmRunBody(confirmingBody()), undefined, raced);
      expect(res.status).toBe(200);
      expect(landed).toBe(true);
      expect(h.requestRow(requestId)).toMatchObject({ status: "approving", auto_denied: 0 });
      expect(h.review(firstId).auto_deny_state).toBe("not_eligible");
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
      expect(depositorMails(calls)).toHaveLength(0);
    });
  });

  test("a request blocked just before the deny's batch is not denied: the write is guarded on requested", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      const { requestId, firstId } = await firstRun();
      const confirmId = Number(confirmOf(firstId)?.id);
      expect((await h.claim(confirmId)).status).toBe(200);
      let landed = false;
      const raced = {
        ...h.env(),
        DB: hookedD1(realD1(h.db), {
          batch: (sqls) => {
            if (!landed && sqls.some((s) => s.includes("SET status = 'denied'"))) {
              landed = true;
              // Blocked in the same second the deny read it, so its `updated_at` still matches.
              h.db.run(
                `UPDATE publication_requests SET status = 'blocked', block_reason = 'min_requirements_failed'
                  WHERE id = ?`,
                [requestId],
              );
            }
          },
        }),
      } as Bindings;
      await h.result(confirmId, confirmRunBody(confirmingBody()), undefined, raced);
      expect(landed).toBe(true);
      expect(h.requestRow(requestId)).toMatchObject({ status: "blocked", auto_denied: 0 });
      expect(h.review(firstId).auto_deny_state).toBe("not_eligible");
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
    });
  });

  test("an approval already in flight when the confirming run reports: not_eligible, and the cap is not spent", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      const { requestId, firstId } = await firstRun();
      const confirmId = Number(confirmOf(firstId)?.id);
      expect((await h.claim(confirmId)).status).toBe(200);
      h.db.run(
        "UPDATE publication_requests SET approval_dispatched_at = datetime('now') WHERE id = ?",
        [requestId],
      );
      await h.result(confirmId, confirmRunBody(confirmingBody()));
      expect(h.requestRow(requestId).status).toBe("requested");
      expect(h.review(firstId).auto_deny_state).toBe("not_eligible");
    });
  });
});

describe("the confirming run's inputs name its model", () => {
  test("the inputs route adds the confirming model and effort for a confirming row only", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "shadow" };
    const inputs = async (id: number) => {
      const token = await h.tokenFor(id);
      const res = await h.app.request(
        "/webhooks/publication-review-inputs",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Webhook-Token": token },
          body: JSON.stringify({ review_id: id, dataset_id: PROD_DATASET }),
        },
        h.env(),
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    await withMailCapture(async () => {
      const { firstId } = await firstRun();
      const confirmId = Number(confirmOf(firstId)?.id);
      expect((await h.claim(confirmId)).status).toBe(200);
      const confirming = await inputs(confirmId);
      expect(confirming.status).toBe(200);
      expect(confirming.body.confirm).toEqual({
        model: CONFIRMING_MODEL,
        effort: CONFIRMING_EFFORT,
      });

      const { requestId } = seedScreenedRequest(h.db, { datasetId: "nm000481" });
      const plain = seedPublicationReview(h.db, {
        requestId,
        datasetId: "nm000481",
        state: "dispatched",
        claimed: true,
      });
      const token = await h.tokenFor(plain, "nm000481");
      const res = await h.app.request(
        "/webhooks/publication-review-inputs",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Webhook-Token": token },
          body: JSON.stringify({ review_id: plain, dataset_id: "nm000481" }),
        },
        h.env(),
      );
      expect(res.status).toBe(200);
      expect("confirm" in ((await res.json()) as Record<string, unknown>)).toBe(false);
    });
  });
});

describe("the reversal", () => {
  const restore = (datasetId: string, body: Record<string, unknown> = {}) =>
    h.app.request(
      `/admin/publish/${datasetId}/restore`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer autodeny-admin-key-0123456789abcdef01",
        },
        body: JSON.stringify(body),
      },
      h.env(),
    );

  test("an administrator restores an automatic denial, with an audit row; a second restore is refused", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    let requestId = 0;
    await withMailCapture(async () => {
      const run = await firstRun();
      requestId = run.requestId;
      await confirmRun(run.firstId, confirmingBody());
    });
    expect(h.requestRow(requestId).status).toBe("denied");
    const res = await restore(PROD_DATASET, { request_id: requestId });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ dataset_id: PROD_DATASET, request_id: requestId });
    expect(h.requestRow(requestId)).toMatchObject({
      status: "requested",
      auto_denied: 0,
      denied_by: null,
      denied_reason: null,
      denied_at: null,
    });
    const audit = auditRows("publication_restore");
    expect(audit).toHaveLength(1);
    expect(JSON.parse(String(audit[0]?.details))).toEqual({
      request_id: requestId,
      auto_denied: true,
    });

    const again = await restore(PROD_DATASET);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("not_denied");
    expect(auditRows("publication_restore")).toHaveLength(1);
  });

  test("refused for a withdrawn request, a request that is not the newest, and a dataset with none", async () => {
    await accounts();
    const { requestId } = seedScreenedRequest(h.db, { datasetId: PROD_DATASET });
    h.db.run(
      `UPDATE publication_requests SET status = 'denied', withdrawn_at = datetime('now'),
              denied_at = datetime('now') WHERE id = ?`,
      [requestId],
    );
    const withdrawn = await restore(PROD_DATASET);
    expect(withdrawn.status).toBe(409);
    expect(((await withdrawn.json()) as { code: string }).code).toBe("withdrawn");

    const older = await restore(PROD_DATASET, { request_id: requestId + 100 });
    expect(older.status).toBe(409);
    expect(((await older.json()) as { code: string }).code).toBe("newer_request");

    const none = await restore("nm000489");
    expect(none.status).toBe(404);
    expect(auditRows("publication_restore")).toHaveLength(0);
    expect(h.requestRow(requestId).status).toBe("denied");
  });

  test("a member cannot restore", async () => {
    await accounts();
    await seedUser(h.db, "plainmember", "member", "member-key-0123456789abcdef0123456789");
    const res = await h.app.request(
      `/admin/publish/${PROD_DATASET}/restore`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer member-key-0123456789abcdef0123456789",
        },
        body: "{}",
      },
      h.env(),
    );
    expect(res.status).toBe(403);
  });
});

describe("the dev Worker's mail gate", () => {
  test("on the dev Worker, the denial mail reaches only DEV_EMAIL_ALLOWLIST", async () => {
    await accounts();
    const ownerId = await seedUser(
      h.db,
      "devowner",
      "member",
      "devowner-key-0123456789abcdef0123",
      {
        email: OWNER_EMAIL,
      },
    );
    const devEnv = h.env({
      ENVIRONMENT: "development",
      PUBLICATION_AUTO_DENY_MODE: "on",
      DEV_EMAIL_ALLOWLIST: `depositor_${DEV_DATASET}@example.org`,
    });
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun({ datasetId: DEV_DATASET, env: devEnv });
      h.db.run("UPDATE datasets SET owner_user_id = ? WHERE dataset_id = ?", [
        ownerId,
        DEV_DATASET,
      ]);
      await confirmRun(firstId, confirmRunBody(confirmingBody()), {
        datasetId: DEV_DATASET,
        env: devEnv,
      });
      expect(h.requestRow(requestId).status).toBe("denied");
      const sent = depositorMails(calls, DEV_DATASET).map((m) => m.to);
      expect(sent).toEqual([`depositor_${DEV_DATASET}@example.org`]);
      expect(sendsTo(calls, OWNER_EMAIL)).toHaveLength(0);
      // The dev Worker sends administrators nothing (getAdminEmailsForCategory's fence).
      expect(adminMails(calls)).toHaveLength(0);
    });
  });
});

describe("the administrators' daily digest", () => {
  test("production only, once a day, listing what the automatic denial did", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      const a = await firstRun({ datasetId: "nm000481" });
      await confirmRun(a.firstId, confirmingBody(), { datasetId: "nm000481" });
      const b = await firstRun({ datasetId: "nm000482" });
      await confirmRun(b.firstId, confirmRunBody(confirmingBody({ blockers: [] })), {
        datasetId: "nm000482",
      });
      const c = await firstRun({ datasetId: "nm000483" });
      await confirmRun(
        c.firstId,
        { outcome: "error", error: "model_unavailable" },
        {
          datasetId: "nm000483",
        },
      );
    });
    // Moved into the window, which closes at the digest's own instant.
    h.db.run(
      "UPDATE publication_reviews SET auto_deny_at = datetime('now', '-1 minute') WHERE auto_deny_at IS NOT NULL",
    );

    await withMailCapture(async (calls) => {
      const dev = await sendAutoDenyDigest(h.env({ ENVIRONMENT: "development" }));
      expect(dev).toMatchObject({ skipped: true, claimed: false });
      expect(calls).toHaveLength(0);

      const first = await sendAutoDenyDigest(h.env());
      expect(first).toMatchObject({ skipped: false, claimed: true, rows: 3 });
      const mail = sendsTo(calls, ADMIN_EMAIL);
      expect(mail).toHaveLength(1);
      expect(mail[0]?.subject).toBe("[NEMAR] Automatic denials: daily digest");
      const text = textOf(mail[0]?.html ?? "");
      expect(text).toContain("Denied (1)");
      expect(text).toContain("Automated review disagreed (1)");
      // Shown apart from a disagreement.
      expect(text).toContain("Confirming run did not finish (1)");
      expect(text).toContain("nm000481 request");
      expect(text).toContain("readme_missing_or_stub");
      expect(text).toContain(AUTO_DENY_STATE_COPY.denied.statement);
      expect(text).not.toContain(SUMMARY_SENTINEL);
      expect(text).not.toContain(NOTE_SENTINEL);

      const second = await sendAutoDenyDigest(h.env());
      expect(second.claimed).toBe(false);
      expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(1);
    });
  });
});

describe("the administrators' mail for a review that passed (ADR 0139, decision 8)", () => {
  async function passMail(status: "clean" | "review"): Promise<string> {
    await accounts();
    const { requestId } = seedScreenedRequest(h.db, {
      datasetId: PROD_DATASET,
      status,
      mailed: false,
    });
    seedPublicationReview(h.db, {
      requestId,
      datasetId: PROD_DATASET,
      state: "reported",
      report: reportBody({ blockers: [], lineage: { outcome: "compatible", credited: true } }),
    });
    let text = "";
    await withMailCapture(async (calls) => {
      expect(await notifyAdminsOfScreen(h.env(), requestId)).toBe("sent");
      const mail = adminMails(calls);
      expect(mail).toHaveLength(1);
      text = textOf(mail[0]?.html ?? "");
      expect(mail[0]?.html).not.toContain(SUMMARY_SENTINEL);
    });
    return text;
  }

  test("gate clear: Ready to approve, with the gate, the minimums, the lineage, the four answers and the command", async () => {
    const text = await passMail("clean");
    expect(text).toContain("Ready to approve");
    expect(text).toContain("Identifier screen gate: clear.");
    expect(text).toContain("The minimum requirements are met at the reviewed commit.");
    expect(text).toContain("License lineage: Every upstream source is in the public domain");
    expect(text).toContain(`nemar admin dataset publish license-lineage ${PROD_DATASET}`);
    expect(text).toContain("Whether the README is complete and agrees with the dataset: yes.");
    expect(text).toContain("Whether the name describes the dataset: yes.");
    expect(text).toContain(`nemar admin dataset publish approve ${PROD_DATASET}`);
    expect(text).not.toContain("still needs an acknowledgment");
  });

  test("gate acknowledge: the review passed, the screen still needs an acknowledgment, and its status line is quoted", async () => {
    const text = await passMail("review");
    expect(text).toContain("Review passed; the identifier screen still needs an acknowledgment");
    expect(text).not.toContain("Ready to approve");
    expect(text).toMatch(/The identifier screen says: "Identifier screen: [^"]+"/);
    expect(text).toContain("Identifier screen gate: needs an acknowledgment.");
    expect(text).toContain(
      `nemar admin dataset publish approve ${PROD_DATASET} --acknowledge-identifier-screen`,
    );
  });

  test("a fail is not a pass: neither headline", async () => {
    await accounts();
    const { requestId } = seedScreenedRequest(h.db, { datasetId: PROD_DATASET, mailed: false });
    seedPublicationReview(h.db, {
      requestId,
      datasetId: PROD_DATASET,
      state: "reported",
      report: reportBody(),
    });
    await withMailCapture(async (calls) => {
      expect(await notifyAdminsOfScreen(h.env(), requestId)).toBe("sent");
      const text = textOf(adminMails(calls)[0]?.html ?? "");
      expect(text).toContain("Publication review: FAIL");
      expect(text).not.toContain("Ready to approve");
      expect(text).not.toContain("Review passed");
    });
  });
});

describe("a confirming run and the allowances (ADR 0139: the platform's own check)", () => {
  const head = (n: number) => n.toString(16).padStart(40, "c");

  test("it is left out of the depositor's tally: a depositor whose reviews were confirmed is not held", async () => {
    await accounts();
    const { userId } = seedScreenedRequest(h.db, { datasetId: "nm000481" });
    // Four of the depositor's own calls today, each confirmed by a confirming run: eight rows.
    for (let i = 0; i < 4; i++) {
      const { requestId } = seedScreenedRequest(h.db, {
        datasetId: `nm00049${i}`,
        requestedBy: userId,
      });
      const firstId = seedPublicationReview(h.db, {
        requestId,
        datasetId: `nm00049${i}`,
        state: "reported",
        report: reportBody(),
      });
      const c = seedPublicationReview(h.db, {
        requestId,
        datasetId: `nm00049${i}`,
        head: head(i + 1),
        state: "reported",
        report: reportBody({ head: head(i + 1) }),
      });
      h.db.run("UPDATE publication_reviews SET confirm_of = ? WHERE id = ?", [firstId, c]);
    }
    // A fifth request of the depositor starts its review: 4 + 1 is inside the cap of 5, and the
    // four confirming calls do not count.
    const { requestId } = seedScreenedRequest(h.db, {
      datasetId: "nm000485",
      requestedBy: userId,
      status: "pending",
    });
    await withMailCapture(async () => {
      expect((await h.screenResult(requestId, "nm000485")).status).toBe(200);
    });
    const started = h.db
      .query(
        "SELECT state, detail FROM publication_reviews WHERE request_id = ? AND confirm_of IS NULL",
      )
      .get(requestId);
    expect(started).toEqual({ state: "dispatched", detail: null });
  });

  test("it is held by the platform's allowance: past it, the confirming run is declined and nothing denies", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    // The platform's full allowance of calls today, on another dataset.
    const { requestId: other } = seedScreenedRequest(h.db, { datasetId: "nm000488" });
    for (let i = 0; i < PLATFORM_DAILY_CAP; i++) {
      seedPublicationReview(h.db, {
        requestId: other,
        datasetId: "nm000488",
        head: head(100 + i),
        state: "reported",
        report: reportBody({ head: head(100 + i) }),
      });
    }
    await withMailCapture(async () => {
      const { requestId, firstId } = await firstRun();
      expect(confirmOf(firstId)).toMatchObject({ state: "declined", detail: "platform_limit" });
      expect(h.dispatches()).toHaveLength(0);
      expect(h.requestRow(requestId).status).toBe("requested");
      // Nothing will confirm it, and the first run says so.
      expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
    });
  });
});

// ============================================================================
// Review round 1
// ============================================================================

function mailState(firstId: number) {
  return h.db
    .query(
      "SELECT denial_mail_state AS state, denial_mail_attempts AS attempts FROM publication_reviews WHERE id = ?",
    )
    .get(firstId) as { state: string | null; attempts: number };
}

/** A new UTC day for the digest: the claim of today is moved to the past, as a day passing does. */
function nextDigestDay(): void {
  h.db.run("UPDATE publication_auto_deny_digests SET day = date(day, '-1 day')");
}

describe("the denial mail is never silent", () => {
  test("a send that fails is recorded failed, retried once by the daily tick, and listed when it fails again", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    let firstId = 0;
    let requestId = 0;
    await withMailCapture(
      async (calls) => {
        const run = await firstRun();
        firstId = run.firstId;
        requestId = run.requestId;
        await confirmRun(firstId, confirmingBody());
        expect(h.requestRow(requestId).status).toBe("denied");
        expect(depositorMails(calls).length).toBeGreaterThan(0);
      },
      { code: "E_INTERNAL_SERVER_ERROR" },
    );
    expect(mailState(firstId)).toEqual({ state: "failed", attempts: 1 });

    // The daily tick tries it again; it fails again, and the digest (which reaches the
    // administrators this time) lists it.
    let tries = 0;
    await withMailCapture(
      async (calls) => {
        const r = await sendAutoDenyDigest(h.env());
        tries = depositorMails(calls).length;
        expect(r).toMatchObject({ claimed: true, retried: 1 });
      },
      { code: "E_INTERNAL_SERVER_ERROR" },
    );
    expect(tries).toBeGreaterThan(0);
    expect(mailState(firstId)).toEqual({ state: "failed", attempts: 2 });

    nextDigestDay();
    await withMailCapture(async (calls) => {
      const r = await sendAutoDenyDigest(h.env());
      // Tried twice already: not tried a third time.
      expect(r).toMatchObject({ claimed: true, retried: 0, undelivered: 1 });
      expect(depositorMails(calls)).toHaveLength(0);
      const text = textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "");
      expect(text).toContain("Denial mail not delivered (1)");
      expect(text).toContain(`${PROD_DATASET} request ${requestId}`);
    });
    expect(
      h.db
        .query("SELECT denial_mail_listed_at AS at FROM publication_reviews WHERE id = ?")
        .get(firstId),
    ).not.toEqual({ at: null });

    // Listed once: the next digest, whose window no longer holds the denial either way, does not
    // list it again.
    nextDigestDay();
    await withMailCapture(async (calls) => {
      const r = await sendAutoDenyDigest(h.env());
      expect(r).toMatchObject({ claimed: true, undelivered: 0 });
      expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(0);
    });
  });

  test("an undelivered mail is listed by its state, not its window, even long after the denial", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    let firstId = 0;
    let requestId = 0;
    await withMailCapture(
      async () => {
        const run = await firstRun();
        firstId = run.firstId;
        requestId = run.requestId;
        await confirmRun(firstId, confirmingBody());
      },
      { code: "E_INTERNAL_SERVER_ERROR" },
    );
    // Failed twice, and denied a week before the last digest that was sent.
    h.db.run(
      `UPDATE publication_reviews SET denial_mail_attempts = 2,
              auto_deny_at = datetime('now', '-7 days') WHERE id = ?`,
      [firstId],
    );
    h.db.run(
      `INSERT INTO publication_auto_deny_digests (day, window_end, sent_at)
       VALUES ('2000-01-01', datetime('now', '-1 hour'), datetime('now', '-1 hour'))`,
    );
    await withMailCapture(async (calls) => {
      const r = await sendAutoDenyDigest(h.env());
      expect(r).toMatchObject({ claimed: true, rows: 0, undelivered: 1 });
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).toContain(
        `${PROD_DATASET} request ${requestId}`,
      );
    });
  });

  test("a failed mail that the retry delivers is sent, and not listed", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    let firstId = 0;
    await withMailCapture(
      async () => {
        const run = await firstRun();
        firstId = run.firstId;
        await confirmRun(firstId, confirmingBody());
      },
      { code: "E_INTERNAL_SERVER_ERROR" },
    );
    await withMailCapture(async (calls) => {
      const r = await sendAutoDenyDigest(h.env());
      expect(r).toMatchObject({ retried: 1, undelivered: 0 });
      expect(depositorMails(calls).length).toBeGreaterThan(0);
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).not.toContain(
        "Denial mail not delivered",
      );
    });
    expect(mailState(firstId)).toEqual({ state: "sent", attempts: 2 });
  });

  test("the dev fence holding every recipient is recorded fenced, not sent", async () => {
    await accounts();
    const devEnv = h.env({
      ENVIRONMENT: "development",
      PUBLICATION_AUTO_DENY_MODE: "on",
      DEV_EMAIL_ALLOWLIST: "",
    });
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun({ datasetId: DEV_DATASET, env: devEnv });
      await confirmRun(firstId, confirmingBody(), { datasetId: DEV_DATASET, env: devEnv });
      expect(h.requestRow(requestId).status).toBe("denied");
      expect(depositorMails(calls, DEV_DATASET)).toHaveLength(0);
      expect(mailState(firstId)).toEqual({ state: "fenced", attempts: 1 });
    });
  });
});

describe("a confirming run that never confirms is confirm_failed, and the digest shows it", () => {
  test("its dispatch fails", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    h.dispatchStatus = 500;
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun();
      expect(confirmOf(firstId)).toMatchObject({ state: "errored", detail: "dispatch_failed" });
      expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
      expect(h.requestRow(requestId).status).toBe("requested");
      // The administrators are told now, with the state's line.
      expect(textOf(adminMails(calls)[0]?.html ?? "")).toContain(
        AUTO_DENY_STATE_COPY.confirm_failed.statement,
      );
    });
    await withMailCapture(async (calls) => {
      expect(await sendAutoDenyDigest(h.env())).toMatchObject({ rows: 1 });
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).toContain(
        "Confirming run did not finish (1)",
      );
    });
  });

  test("the watchdog expires it", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async (calls) => {
      const { requestId, firstId } = await firstRun();
      const confirmId = Number(confirmOf(firstId)?.id);
      expect(h.review(firstId).auto_deny_state).toBe("none");
      h.db.run(
        "UPDATE publication_reviews SET created_at = datetime('now', '-45 minutes') WHERE id = ?",
        [confirmId],
      );
      const swept = await sweepPublicationReviews(h.env());
      expect(swept.timedOut).toBe(1);
      expect(h.review(confirmId).state).toBe("unreported");
      expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
      expect(h.requestRow(requestId).status).toBe("requested");
      expect(textOf(adminMails(calls)[0]?.html ?? "")).toContain(
        AUTO_DENY_STATE_COPY.confirm_failed.statement,
      );
      // A late report of the expired run decides nothing.
      expect((await h.claim(confirmId)).status).toBe(200);
      await h.result(confirmId, confirmRunBody(confirmingBody()));
      expect(h.requestRow(requestId).status).toBe("requested");
      expect(h.review(firstId).auto_deny_state).toBe("confirm_failed");
    });
    await withMailCapture(async (calls) => {
      expect(await sendAutoDenyDigest(h.env())).toMatchObject({ rows: 1 });
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).toContain(
        "Confirming run did not finish (1)",
      );
    });
  });
});

describe("a stale review is never denied", () => {
  /** The request's screened head, moved as a re-screen of a new commit leaves it. */
  function rescreen(requestId: number, head: string): void {
    h.db.run(
      `UPDATE publication_requests
          SET identifier_screen_report = json_set(identifier_screen_report, '$.head', ?)
        WHERE id = ?`,
      [head, requestId],
    );
  }

  /** The common end: nothing denied, and `decide` wrote its word (so it ran). */
  function notDenied(requestId: number, firstId: number, status = "requested"): void {
    expect(h.requestRow(requestId)).toMatchObject({ status, auto_denied: 0 });
    expect(h.review(firstId).auto_deny_state).toBe("not_eligible");
    expect(h.review(firstId).auto_deny_at).not.toBeNull();
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
  }

  async function claimed(): Promise<{ requestId: number; firstId: number; confirmId: number }> {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    const { requestId, firstId } = await firstRun();
    const confirmId = Number(confirmOf(firstId)?.id);
    expect((await h.claim(confirmId)).status).toBe(200);
    return { requestId, firstId, confirmId };
  }

  test("a re-screen to a new head before the confirming result", async () => {
    await withMailCapture(async () => {
      const { requestId, firstId, confirmId } = await claimed();
      rescreen(requestId, "f".repeat(40));
      // `decide` itself sees the review is no longer in force: the deny's batch never runs.
      let batched = false;
      const watched = {
        ...h.env(),
        DB: hookedD1(realD1(h.db), {
          batch: (sqls) => {
            if (sqls.some((sql) => sql.includes("SET status = 'denied'"))) batched = true;
          },
        }),
      } as Bindings;
      await h.result(confirmId, confirmRunBody(confirmingBody()), undefined, watched);
      expect(batched).toBe(false);
      notDenied(requestId, firstId);
    });
  });

  test("a withdrawal before it", async () => {
    await withMailCapture(async () => {
      const { requestId, firstId, confirmId } = await claimed();
      h.db.run(
        `UPDATE publication_requests SET status = 'denied', withdrawn_at = datetime('now'),
                denied_at = datetime('now') WHERE id = ?`,
        [requestId],
      );
      await h.result(confirmId, confirmRunBody(confirmingBody()));
      // Still the depositor's own withdrawal, untouched.
      notDenied(requestId, firstId, "denied");
      expect(h.requestRow(requestId).withdrawn_at).not.toBeNull();
      expect(h.requestRow(requestId).denied_by).toBeNull();
    });
  });

  test("a newer request of the dataset", async () => {
    await withMailCapture(async () => {
      const { requestId, firstId, confirmId } = await claimed();
      const newer = seedScreenedRequest(h.db, { datasetId: PROD_DATASET });
      h.db.run(
        "UPDATE publication_requests SET requested_at = datetime('now', '+1 minute') WHERE id = ?",
        [newer.requestId],
      );
      await h.result(confirmId, confirmRunBody(confirmingBody()));
      notDenied(requestId, firstId);
      expect(h.requestRow(newer.requestId)).toMatchObject({ status: "requested", auto_denied: 0 });
    });
  });

  test("two earlier automatic denials recorded after the first run", async () => {
    // The request gets a high id (a closed request of another dataset holds id 100), so the two
    // seeded after it can be EARLIER ones.
    const other = seedScreenedRequest(h.db, { datasetId: "nm000489" });
    h.db.run("UPDATE publication_requests SET id = 100, status = 'published' WHERE id = ?", [
      other.requestId,
    ]);
    await withMailCapture(async () => {
      const { requestId, firstId, confirmId } = await claimed();
      expect(requestId).toBeGreaterThan(100);
      for (const id of [10, 11]) {
        h.db.run(
          `INSERT INTO publication_requests (id, dataset_id, requested_by, status, auto_denied,
                                              denied_at, requested_at)
           VALUES (?, ?, ?, 'denied', 1, datetime('now', '-1 day'), datetime('now', '-2 days'))`,
          [id, PROD_DATASET, Number(h.requestRow(requestId).requested_by)],
        );
      }
      await h.result(confirmId, confirmRunBody(confirmingBody()));
      notDenied(requestId, firstId);
    });
  });

  test("a head change between decide's read and the batch: the SQL guard alone stops the write", async () => {
    await withMailCapture(async () => {
      const { requestId, firstId, confirmId } = await claimed();
      let landed = false;
      const raced = {
        ...h.env(),
        DB: hookedD1(realD1(h.db), {
          batch: (sqls) => {
            if (!landed && sqls.some((s) => s.includes("SET status = 'denied'"))) {
              landed = true;
              rescreen(requestId, "e".repeat(40));
            }
          },
        }),
      } as Bindings;
      await h.result(confirmId, confirmRunBody(confirmingBody()), undefined, raced);
      // The batch ran (the claim was taken and given back): only the guard could refuse it.
      expect(landed).toBe(true);
      notDenied(requestId, firstId);
    });
  });
});

describe("restore marks the review restored", () => {
  test("restored, never denied automatically again for that head, and its cap place stays counted", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on", PUBLICATION_AUTO_DENY_DAILY_CAP: "1" };
    let run: FirstRun | null = null;
    await withMailCapture(async () => {
      run = await firstRun();
      await confirmRun(run.firstId, confirmingBody());
    });
    const { requestId, firstId } = run as unknown as FirstRun;
    const res = await h.app.request(
      `/admin/publish/${PROD_DATASET}/restore`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer autodeny-admin-key-0123456789abcdef01",
        },
        body: "{}",
      },
      h.env(),
    );
    expect(res.status).toBe(200);
    expect(h.review(firstId).auto_deny_state).toBe("restored");
    expect(h.review(firstId).auto_deny_at).not.toBeNull();
    expect(h.requestRow(requestId).status).toBe("requested");

    // The same first run's step again starts nothing.
    const before = h.dispatches().length;
    expect(await autoDenyStep(h.env(), firstId)).toBe("not_eligible");
    expect(h.dispatches()).toHaveLength(before);

    // The restored denial still holds the day's only place: another agreed fail is capped.
    await withMailCapture(async () => {
      const other = await firstRun({ datasetId: "nm000481" });
      await confirmRun(other.firstId, confirmingBody(), { datasetId: "nm000481" });
      expect(h.review(other.firstId).auto_deny_state).toBe("capped");
    });
  });
});

describe("the digest's robustness", () => {
  /** `n` first runs the automatic denial disagreed on, a minute apart, oldest first. */
  function seedDisagreed(n: number): void {
    const { requestId } = seedScreenedRequest(h.db, { datasetId: "nm000488" });
    const insert = h.db.query(
      `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
                                        state, detail, decided_at, auto_deny_state, auto_deny_at)
       VALUES (?, 'nm000488', ?, 0, 1, 'errored', 'workflow_failed', datetime('now'),
               'disagreed', datetime('now', ?))`,
    );
    for (let i = 0; i < n; i++) {
      insert.run(requestId, i.toString(16).padStart(40, "0"), `-${n - i + 1} minutes`);
    }
  }

  test("past 500 rows it lists 500, says how many more, and the next digest lists the rest", async () => {
    await accounts();
    seedDisagreed(503);
    await withMailCapture(async (calls) => {
      const r = await sendAutoDenyDigest(h.env());
      expect(r).toMatchObject({ rows: 500, more: 3 });
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).toContain(
        "3 more not shown; they are in the next digest.",
      );
    });
    nextDigestDay();
    await withMailCapture(async (calls) => {
      const r = await sendAutoDenyDigest(h.env());
      expect(r).toMatchObject({ rows: 3, more: 0 });
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).toContain(
        "Automated review disagreed (3)",
      );
    });
  });

  test("a fault after the day's claim releases the claim, so the next tick sends it", async () => {
    await accounts();
    seedDisagreed(2);
    const faulty = {
      ...h.env(),
      DB: hookedD1(realD1(h.db), {
        statement: (sql) => {
          if (
            sql.includes("SELECT COUNT(*) AS n FROM publication_reviews WHERE confirm_of IS NULL")
          ) {
            throw new Error("D1_ERROR: simulated");
          }
        },
      }),
    } as Bindings;
    await withMailCapture(async (calls) => {
      await expect(sendAutoDenyDigest(faulty)).rejects.toThrow("simulated");
      expect(h.db.query("SELECT COUNT(*) AS n FROM publication_auto_deny_digests").get()).toEqual({
        n: 0,
      });
      expect(await sendAutoDenyDigest(h.env())).toMatchObject({ claimed: true, rows: 2 });
      expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(1);
    });
  });

  test("a missing service account is recorded, and the digest says nothing was denied", async () => {
    await seedUser(h.db, "autodenyadmin", "admin", "autodeny-admin-key-0123456789abcdef01", {
      email: ADMIN_EMAIL,
    });
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on" };
    await withMailCapture(async () => {
      const { requestId, firstId } = await firstRun();
      await confirmRun(firstId, confirmingBody());
      expect(h.review(firstId).auto_deny_state).toBe("no_service_account");
      expect(h.requestRow(requestId).status).toBe("requested");
    });
    await withMailCapture(async (calls) => {
      await sendAutoDenyDigest(h.env());
      expect(textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "")).toContain(
        "Service account missing; nothing was denied (1)",
      );
    });
  });
});

describe("the resume of a capped request (ADR 0139, amended by the owner on 2026-11-28)", () => {
  const ADMIN_KEY = "Bearer autodeny-admin-key-0123456789abcdef01";

  /** An agreed fail capped in `on` (a limit of 0), through the real routes. */
  async function cappedRun(datasetId = PROD_DATASET, body: BodyOptions = {}): Promise<FirstRun> {
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on", PUBLICATION_AUTO_DENY_DAILY_CAP: "0" };
    let run: FirstRun | null = null;
    await withMailCapture(async () => {
      run = await firstRun({ datasetId, ...body });
      await confirmRun((run as FirstRun).firstId, confirmingBody(body), { datasetId });
    });
    const r = run as unknown as FirstRun;
    expect(h.review(r.firstId)).toMatchObject({
      auto_deny_state: "capped",
      auto_deny_capped_mode: "on",
      auto_deny_codes: (body.blockers ?? ["readme_missing_or_stub"]).join(","),
    });
    return r;
  }

  /** The limit the resume reads from now on. */
  function limit(cap: string, mode = "on"): void {
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: mode, PUBLICATION_AUTO_DENY_DAILY_CAP: cap };
  }

  /** A denial counted by the window, recorded `offset` from now (SQLite's modifier). */
  function seedCounted(offset: string): number {
    const { requestId } = seedScreenedRequest(h.db, { datasetId: "nm000499" });
    h.db.run(
      `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
                                        state, detail, decided_at, auto_deny_state, auto_deny_at)
       VALUES (?, 'nm000499', ?, 0, 1, 'errored', 'workflow_failed', datetime('now'),
               'denied', datetime('now', '-1 day', ?))`,
      [requestId, "c".repeat(40), offset],
    );
    return Number((h.db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
  }

  function notResumed(run: FirstRun, why: string, status = "requested"): void {
    expect(h.review(run.firstId)).toMatchObject({
      auto_deny_state: "not_eligible",
      auto_deny_resume_why: why,
    });
    expect(h.requestRow(run.requestId)).toMatchObject({ status, auto_denied: 0 });
  }

  test("the 24-hour window, not a UTC day: a capped request is denied when a counted denial leaves the window, not before", async () => {
    await accounts();
    const run = await cappedRun();
    const confirmId = Number(confirmOf(run.firstId)?.id);
    limit("1");
    const counted = seedCounted("+1 minute");
    await withMailCapture(async (calls) => {
      // The counted denial is 23 hours 59 minutes old: no room, nothing read.
      expect(await resumeCappedDenials(h.env())).toMatchObject({ room: 0, read: 0, denied: 0 });
      expect(h.review(run.firstId).auto_deny_state).toBe("capped");
      expect(depositorMails(calls)).toHaveLength(0);

      // A minute past 24 hours it has left the window, whatever the UTC day.
      h.db.run(
        "UPDATE publication_reviews SET auto_deny_at = datetime('now', '-1 day', '-1 minute') WHERE id = ?",
        [counted],
      );
      expect(await resumeCappedDenials(h.env())).toMatchObject({ room: 1, read: 1, denied: 1 });
      // Denied exactly as a confirmed agreement is: as nemarAdmin, the stored reasons, the audit
      // row, the depositor's mail.
      expect(h.requestRow(run.requestId)).toMatchObject({
        status: "denied",
        auto_denied: 1,
        denied_by: serviceId,
        denied_reason: "question_failed",
      });
      expect(h.review(run.firstId)).toMatchObject({
        auto_deny_state: "denied",
        auto_deny_codes: "readme_missing_or_stub",
        auto_deny_resume_why: null,
        denial_mail_state: "sent",
      });
      const audit = auditRows(AUTO_DENY_AUDIT_ACTION);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ user_id: serviceId, resource_id: PROD_DATASET });
      expect(JSON.parse(String(audit[0]?.details))).toMatchObject({
        request_id: run.requestId,
        review_ids: [run.firstId, confirmId],
        head: SCREENED_HEAD,
        input_digest: DIGEST,
        codes: ["readme_missing_or_stub"],
        reasons: ["question_failed"],
      });
      const mail = depositorMails(calls);
      expect(mail).toHaveLength(1);
      expect(textOf(mail[0]?.html ?? "")).toContain(
        AUTO_DENY_CODE_COPY.readme_missing_or_stub.statement,
      );
      // The resumed denial takes the window's place: the next tick has no room.
      expect(await resumeCappedDenials(h.env())).toMatchObject({ room: 0, denied: 0 });
    });
  });

  test("a stale request, review or head is never denied: each ends not_eligible with why, and the digest says so", async () => {
    await accounts();
    const approved = await cappedRun("nm000481");
    const moved = await cappedRun("nm000482");
    const digest = await cappedRun("nm000483");
    const rules = await cappedRun("nm000484");
    const again = await cappedRun("nm000485");
    // Approved since; re-screened to another commit; the confirming row's digest is not the first
    // run's; the stored codes are not among the reports' agreement under today's rules; the review
    // was superseded by another in force.
    h.db.run("UPDATE publication_requests SET status = 'published' WHERE id = ?", [
      approved.requestId,
    ]);
    h.db.run(
      `UPDATE publication_requests
          SET identifier_screen_report = json_set(identifier_screen_report, '$.head', ?)
        WHERE id = ?`,
      ["f".repeat(40), moved.requestId],
    );
    h.db.run("UPDATE publication_reviews SET input_digest = ? WHERE confirm_of = ?", [
      "cd".repeat(32),
      digest.firstId,
    ]);
    h.db.run("UPDATE publication_reviews SET auto_deny_codes = 'steering_attempt' WHERE id = ?", [
      rules.firstId,
    ]);
    h.db.run(
      "UPDATE publication_reviews SET superseded_at = datetime('now'), superseded_by = id WHERE id = ?",
      [again.firstId],
    );
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ read: 5, denied: 0, ended: 5 });
      expect(depositorMails(calls, "nm000481")).toHaveLength(0);
    });
    notResumed(approved, "not_requested", "published");
    notResumed(moved, "not_current");
    notResumed(digest, "review_changed");
    notResumed(rules, "rules_changed");
    notResumed(again, "not_current");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);

    h.db.run(
      "UPDATE publication_reviews SET auto_deny_at = datetime('now', '-1 minute') WHERE auto_deny_at IS NOT NULL",
    );
    await withMailCapture(async (calls) => {
      await sendAutoDenyDigest(h.env());
      const text = textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "");
      expect(text).toContain("Waited for the limit, not denied; a person decides (5)");
      expect(text).toContain(`nm000482 request ${moved.requestId}: the review was no longer`);
    });
  });

  test("an administrator acting first wins: denied by a person and restored, it is never resumed into a denial", async () => {
    await accounts();
    const run = await cappedRun();
    const deny = await h.app.request(
      `/admin/publish/${PROD_DATASET}/deny`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: ADMIN_KEY },
        body: JSON.stringify({ reason: "Please fix the README." }),
      },
      h.env(),
    );
    expect(deny.status).toBe(200);
    const restore = await h.app.request(
      `/admin/publish/${PROD_DATASET}/restore`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: ADMIN_KEY },
        body: "{}",
      },
      h.env(),
    );
    expect(restore.status).toBe(200);
    expect(h.requestRow(run.requestId).status).toBe("requested");
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ read: 0, denied: 0 });
      expect(depositorMails(calls)).toHaveLength(0);
    });
    notResumed(run, "decided");

    // An administrator's approval in flight, or a denial, before the tick: not_requested.
    const other = await cappedRun("nm000481");
    h.db.run(
      "UPDATE publication_requests SET approval_dispatched_at = datetime('now') WHERE id = ?",
      [other.requestId],
    );
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 1 });
    });
    notResumed(other, "not_requested");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
  });

  test("shadow mode resumes nothing, and a row capped in shadow is never resumed in on; neither does the dev Worker", async () => {
    await accounts();
    const run = await cappedRun();
    limit("100", "shadow");
    expect(await resumeCappedDenials(h.env())).toMatchObject({ skipped: true, denied: 0 });
    limit("100", "off");
    expect(await resumeCappedDenials(h.env())).toMatchObject({ skipped: true });
    limit("100");
    expect(await resumeCappedDenials(h.env({ ENVIRONMENT: "development" }))).toMatchObject({
      skipped: true,
    });
    expect(h.review(run.firstId).auto_deny_state).toBe("capped");
    expect(h.requestRow(run.requestId).status).toBe("requested");

    // Capped in shadow (a limit of 0), then the mode is on: still a person's.
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "shadow", PUBLICATION_AUTO_DENY_DAILY_CAP: "0" };
    let shadowed: FirstRun | null = null;
    await withMailCapture(async () => {
      shadowed = await firstRun({ datasetId: "nm000481" });
      await confirmRun((shadowed as FirstRun).firstId, confirmingBody(), {
        datasetId: "nm000481",
      });
    });
    const s = shadowed as unknown as FirstRun;
    expect(h.review(s.firstId)).toMatchObject({
      auto_deny_state: "capped",
      auto_deny_capped_mode: "shadow",
    });
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ read: 1, denied: 1 });
    });
    expect(h.review(s.firstId).auto_deny_state).toBe("capped");
    expect(h.requestRow(s.requestId).status).toBe("requested");
    expect(h.review(run.firstId).auto_deny_state).toBe("denied");
  });

  test("concurrent ticks deny a row once, and never past the window's room", async () => {
    await accounts();
    const a = await cappedRun("nm000481");
    const b = await cappedRun("nm000482");
    limit("1");
    await withMailCapture(async (calls) => {
      const results = await Promise.all([
        resumeCappedDenials(h.env()),
        resumeCappedDenials(h.env()),
        resumeCappedDenials(h.env()),
      ]);
      expect(results.reduce((n, r) => n + r.denied, 0)).toBe(1);
      const states = [h.review(a.firstId).auto_deny_state, h.review(b.firstId).auto_deny_state];
      expect(states.sort()).toEqual(["capped", "denied"]);
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(1);
      expect(
        depositorMails(calls, "nm000481").length + depositorMails(calls, "nm000482").length,
      ).toBe(1);
    });
    limit("100");
    await withMailCapture(async (calls) => {
      const results = await Promise.all([
        resumeCappedDenials(h.env()),
        resumeCappedDenials(h.env()),
      ]);
      expect(results.reduce((n, r) => n + r.denied, 0)).toBe(1);
      expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(2);
      expect(
        depositorMails(calls, "nm000481").length + depositorMails(calls, "nm000482").length,
      ).toBe(1);
    });
    expect(h.review(a.firstId).auto_deny_state).toBe("denied");
    expect(h.review(b.firstId).auto_deny_state).toBe("denied");
  });

  test("one tick denies at most the batch, oldest first; the next tick takes the rest", async () => {
    await accounts();
    const runs: FirstRun[] = [];
    for (let i = 0; i < AUTO_DENY_RESUME_BATCH + 2; i++) {
      runs.push(await cappedRun(`nm0005${String(i).padStart(2, "0")}`));
    }
    // Oldest first by when they were capped: the last two are made the oldest.
    for (const [i, r] of runs.entries()) {
      const minutes = i >= AUTO_DENY_RESUME_BATCH ? 100 + i : 50 - i;
      h.db.run("UPDATE publication_reviews SET auto_deny_at = datetime('now', ?) WHERE id = ?", [
        `-${minutes} minutes`,
        r.firstId,
      ]);
    }
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({
        denied: AUTO_DENY_RESUME_BATCH,
      });
    });
    const denied = runs.filter((r) => h.review(r.firstId).auto_deny_state === "denied");
    expect(denied).toHaveLength(AUTO_DENY_RESUME_BATCH);
    // The two oldest were taken; the newest of the rest waits.
    expect(h.review(runs[AUTO_DENY_RESUME_BATCH]?.firstId ?? 0).auto_deny_state).toBe("denied");
    expect(h.review(runs[AUTO_DENY_RESUME_BATCH - 1]?.firstId ?? 0).auto_deny_state).toBe("capped");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 2 });
    });
    expect(runs.every((r) => h.review(r.firstId).auto_deny_state === "denied")).toBe(true);
  });

  test("the copy: the administrators' mail, the card and the digest name the 24-hour limit and the resume", async () => {
    await accounts();
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "on", PUBLICATION_AUTO_DENY_DAILY_CAP: "0" };
    await withMailCapture(async (calls) => {
      const run = await firstRun();
      await confirmRun(run.firstId, confirmingBody());
      const text = textOf(adminMails(calls)[0]?.html ?? "");
      expect(text).toContain(
        "Recommended: deny. The automatic-denial limit (0 in 24 hours) was reached. This request is still pending; NEMAR checks it again when the limit has room.",
      );
      expect(text).not.toContain("today");
    });
    h.db.run(
      "UPDATE publication_reviews SET auto_deny_at = datetime('now', '-1 minute') WHERE auto_deny_at IS NOT NULL",
    );
    await withMailCapture(async (calls) => {
      await sendAutoDenyDigest(h.env());
      const text = textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "");
      expect(text).toContain("Recommended: deny (24-hour limit reached) (1)");
      expect(text).toContain("Mode: on. Limit: 0 automatic denials in any 24 hours.");
    });
  });

  /** Record an administrator's override on a first run with the gate's own statement, as the gate read it. */
  function recordOverride(firstId: number, adminId: number): number {
    const r = h.review(firstId);
    return h.db
      .query(RECORD_OVERRIDE_SQL)
      .run(
        adminId,
        JSON.stringify(["question_failed"]),
        firstId,
        Number(r.request_id),
        String(r.head_sha),
        Number(r.anonymous),
        String(r.state),
        String(r.created_at),
        r.decided_at as string | null,
        null,
      ).changes;
  }

  function adminId(): number {
    return Number(
      (h.db.query("SELECT id FROM users WHERE username = 'autodenyadmin'").get() as { id: number })
        .id,
    );
  }

  test("an approval over the fail whose dispatch failed (override on record, request still waiting) is never denied", async () => {
    await accounts();
    const run = await cappedRun();
    expect(recordOverride(run.firstId, adminId())).toBe(1);
    expect(h.requestRow(run.requestId).status).toBe("requested");
    limit("100");
    // The re-check itself ends it: the deny's batch never runs.
    let batched = false;
    const watched = {
      ...h.env(),
      DB: hookedD1(realD1(h.db), {
        batch: (sqls) => {
          if (sqls.some((q) => q.includes("SET status = 'denied'"))) batched = true;
        },
      }),
    } as Bindings;
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(watched)).toMatchObject({ denied: 0, ended: 1 });
      expect(await resumeCappedDenials(watched)).toMatchObject({ read: 0, denied: 0 });
      expect(depositorMails(calls)).toHaveLength(0);
    });
    expect(batched).toBe(false);
    notResumed(run, "administrator_decided");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
  });

  test("an override that lands between the re-check and the claim: the claim refuses it, and the wait ends", async () => {
    await accounts();
    const run = await cappedRun();
    limit("100");
    let landed = false;
    const raced = {
      ...h.env(),
      DB: hookedD1(realD1(h.db), {
        batch: (sqls) => {
          if (!landed && sqls.some((q) => q.includes("SET status = 'denied'"))) {
            landed = true;
            expect(recordOverride(run.firstId, adminId())).toBe(1);
          }
        },
      }),
    } as Bindings;
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(raced)).toMatchObject({ denied: 0, ended: 1 });
      expect(depositorMails(calls)).toHaveLength(0);
    });
    expect(landed).toBe(true);
    notResumed(run, "administrator_decided");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
  });

  test("the claim won, the write lost: the claim is taken back in the batch and the row ends not_requested", async () => {
    await accounts();
    const run = await cappedRun();
    limit("100");
    let landed = false;
    const raced = {
      ...h.env(),
      DB: hookedD1(realD1(h.db), {
        batch: (sqls) => {
          if (!landed && sqls.some((q) => q.includes("SET status = 'denied'"))) {
            landed = true;
            h.db.run(
              `UPDATE publication_requests SET status = 'approving', updated_at = datetime('now')
                WHERE id = ?`,
              [run.requestId],
            );
          }
        },
      }),
    } as Bindings;
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(raced)).toMatchObject({ denied: 0, ended: 1 });
      expect(depositorMails(calls)).toHaveLength(0);
    });
    expect(landed).toBe(true);
    notResumed(run, "not_requested", "approving");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
  });

  test("a request that turns anonymous, and two earlier automatic denials, each end with their own word", async () => {
    await accounts();
    // A closed request of another dataset holds id 100, so the requests made next can have EARLIER ones.
    const other = seedScreenedRequest(h.db, { datasetId: "nm000489" });
    h.db.run("UPDATE publication_requests SET id = 100, status = 'published' WHERE id = ?", [
      other.requestId,
    ]);
    const anon = await cappedRun("nm000481");
    const earlier = await cappedRun("nm000482");
    // The request asks for an anonymous release now. The review in force is keyed by the release
    // kind, so the named review is no longer it (`RESUME_WHY_OF_INELIGIBLE` maps `anonymous` too,
    // pinned by the unit test, but the key reads `not_current` first). The deny's own guard
    // (`anonymous = 0`) would refuse it as well.
    h.db.run("UPDATE publication_requests SET anonymous = 1 WHERE id = ?", [anon.requestId]);
    for (const id of [10, 11]) {
      h.db.run(
        `INSERT INTO publication_requests (id, dataset_id, requested_by, status, auto_denied,
                                            denied_at, requested_at)
         VALUES (?, 'nm000482', ?, 'denied', 1, datetime('now', '-1 day'), datetime('now', '-2 days'))`,
        [id, Number(h.requestRow(earlier.requestId).requested_by)],
      );
    }
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 2 });
    });
    notResumed(anon, "not_current");
    notResumed(earlier, "earlier_auto_denials");
  });

  test("a confirming row that is gone, or no longer reported, is review_changed", async () => {
    await accounts();
    const gone = await cappedRun("nm000481");
    const failed = await cappedRun("nm000482");
    h.db.run("DELETE FROM publication_reviews WHERE confirm_of = ?", [gone.firstId]);
    h.db.run(
      `UPDATE publication_reviews
          SET state = 'errored', detail = 'workflow_failed', verdict = NULL, report = NULL,
              scanner_id = NULL, reader_versions = NULL, resolver_version = NULL, models = NULL,
              prompt_version = NULL, input_digest = NULL, enrichment_source = NULL,
              license_matcher = NULL
        WHERE confirm_of = ?`,
      [failed.firstId],
    );
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 2 });
    });
    notResumed(gone, "review_changed");
    notResumed(failed, "review_changed");
  });

  test("two claims of one capped row at the SQL level: the second changes nothing", async () => {
    await accounts();
    const run = await cappedRun();
    const claim = h.db.query(claimSql("capped"));
    expect(claim.run("denied", "readme_missing_or_stub", run.firstId, 100).changes).toBe(1);
    expect(claim.run("denied", "readme_missing_or_stub", run.firstId, 100).changes).toBe(0);
    expect(h.review(run.firstId).auto_deny_state).toBe("denied");
    // And a claim never takes a row an administrator recorded an override on.
    const other = await cappedRun("nm000481");
    expect(recordOverride(other.firstId, adminId())).toBe(1);
    expect(claim.run("denied", "readme_missing_or_stub", other.firstId, 100).changes).toBe(0);
    expect(h.review(other.firstId).auto_deny_state).toBe("capped");
  });

  test("the card, publish show's line and the digest follow the mode the row was capped in", async () => {
    await accounts();
    const on = await cappedRun("nm000481");
    h.envOverrides = { PUBLICATION_AUTO_DENY_MODE: "shadow", PUBLICATION_AUTO_DENY_DAILY_CAP: "0" };
    let shadowed: FirstRun | null = null;
    await withMailCapture(async (calls) => {
      shadowed = await firstRun({ datasetId: "nm000482" });
      await confirmRun((shadowed as FirstRun).firstId, confirmingBody(), {
        datasetId: "nm000482",
      });
      // The administrators' mail of a row capped in shadow says a person decides.
      const text = textOf(adminMails(calls)[0]?.html ?? "");
      expect(text).toContain(
        "(0 in 24 hours) was reached. This request is still pending; a person decides.",
      );
      expect(text).not.toContain("NEMAR checks it again when the limit has room");
    });
    // A row from before migration 0167 has no mode.
    const before = await cappedRun("nm000483");
    h.db.run("UPDATE publication_reviews SET auto_deny_capped_mode = NULL WHERE id = ?", [
      before.firstId,
    ]);
    const card = async (datasetId: string) => {
      const res = await h.app.request(
        `/admin/publish/${datasetId}/review`,
        { headers: { Authorization: ADMIN_KEY } },
        h.env(),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { decision_card?: { auto_deny?: { line: string } } };
      return body.decision_card?.auto_deny?.line ?? "";
    };
    limit("0");
    expect(await card("nm000481")).toContain("NEMAR checks it again when the limit has room");
    expect(await card("nm000482")).toContain("This request is still pending; a person decides.");
    expect(await card("nm000483")).toContain("This request is still pending; a person decides.");
    expect(await card("nm000483")).not.toContain("NEMAR checks it again");
    h.db.run(
      "UPDATE publication_reviews SET auto_deny_at = datetime('now', '-1 minute') WHERE auto_deny_at IS NOT NULL",
    );
    await withMailCapture(async (calls) => {
      await sendAutoDenyDigest(h.env());
      const text = textOf(sendsTo(calls, ADMIN_EMAIL)[0]?.html ?? "");
      expect(text).toContain("Recommended: deny (24-hour limit reached) (3)");
      expect(text).toContain("NEMAR checks it again when the limit has room");
      expect(text).toContain("This request is still pending; a person decides.");
    });
    expect(on.firstId).toBeGreaterThan(0);
  });

  test("the re-check reads today's eligible codes and their document rules: changes_inconsistent and readme_mismatch (#2536)", async () => {
    await accounts();
    const changes = await cappedRun("nm000481", {
      blockers: ["changes_inconsistent"],
      document: "changes",
    });
    const readme = await cappedRun("nm000482", { blockers: ["readme_mismatch"] });
    const sample = await cappedRun("nm000483", { blockers: ["readme_mismatch"] });
    // Since the agreement, the platform's structure read of nm000483 is a sample (one of four
    // sidecars): under today's rule a person decides a readme_mismatch.
    h.db.run(
      `UPDATE publication_reviews
          SET report = json_set(report, '$.evidence.summary.sidecars_read', 1)
        WHERE request_id = ?`,
      [sample.requestId],
    );
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 2, ended: 1 });
      expect(textOf(depositorMails(calls, "nm000481")[0]?.html ?? "")).toContain(
        AUTO_DENY_CODE_COPY.changes_inconsistent.statement,
      );
      expect(textOf(depositorMails(calls, "nm000482")[0]?.html ?? "")).toContain(
        AUTO_DENY_CODE_COPY.readme_mismatch.statement,
      );
      expect(depositorMails(calls, "nm000483")).toHaveLength(0);
    });
    expect(h.requestRow(changes.requestId)).toMatchObject({ status: "denied", auto_denied: 1 });
    expect(h.requestRow(readme.requestId)).toMatchObject({ status: "denied", auto_denied: 1 });
    notResumed(sample, "rules_changed");
  });

  test("a stored changes_inconsistent whose finding is about dataset_description.json, not CHANGES, is rules_changed and never denied", async () => {
    await accounts();
    const run = await cappedRun("nm000481", {
      blockers: ["changes_inconsistent"],
      document: "changes",
    });
    // The stored code stays; the reports now say the finding is about dataset_description.json,
    // which today's rule does not let changes_inconsistent name.
    h.db.run(
      `UPDATE publication_reviews
          SET report = json_set(report, '$.findings[0].document', 'dataset_description')
        WHERE request_id = ?`,
      [run.requestId],
    );
    expect(h.review(run.firstId).auto_deny_codes).toBe("changes_inconsistent");
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 1 });
      expect(depositorMails(calls, "nm000481")).toHaveLength(0);
    });
    notResumed(run, "rules_changed");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
  });

  // -------------------------------------------------------------------------------------------
  // The 0.10.63 seam review: the current commit, the age limit, an acknowledgment, the card.
  // -------------------------------------------------------------------------------------------

  test("main moved past the reviewed commit: head_moved, never denied", async () => {
    await accounts();
    const run = await cappedRun();
    h.githubAnswer = (req) => mainRefAnswer(req, "f".repeat(40));
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 1 });
      expect(depositorMails(calls)).toHaveLength(0);
    });
    notResumed(run, "head_moved");
    expect(auditRows(AUTO_DENY_AUDIT_ACTION)).toHaveLength(0);
    // The card names no mail reason for it: nothing was mailed.
    const res = await h.app.request(
      `/admin/publish/${PROD_DATASET}/review`,
      { headers: { Authorization: ADMIN_KEY } },
      h.env(),
    );
    const body = (await res.json()) as {
      decision_card?: { auto_deny?: { state: string; line: string; codes: string[] } };
    };
    expect(body.decision_card?.auto_deny).toMatchObject({ state: "not_eligible", codes: [] });
    expect(body.decision_card?.auto_deny?.line).toContain(
      "main branch was no longer the reviewed commit",
    );
  });

  test("a failed read of main decides nothing and denies nothing; the next tick reads it again", async () => {
    await accounts();
    const run = await cappedRun();
    limit("100");
    let reads = 0;
    h.githubAnswer = (req, path) => {
      if (!path.endsWith("/git/ref/heads/main")) return null;
      reads++;
      return new Response("upstream error", { status: 502 });
    };
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 0 });
      expect(depositorMails(calls)).toHaveLength(0);
    });
    expect(reads).toBeGreaterThan(0);
    expect(h.review(run.firstId)).toMatchObject({
      auto_deny_state: "capped",
      auto_deny_resume_why: null,
    });
    expect(h.requestRow(run.requestId).status).toBe("requested");
    h.githubAnswer = null;
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 1 });
    });
    expect(h.review(run.firstId).auto_deny_state).toBe("denied");
  });

  test(`a row capped more than ${AUTO_DENY_RESUME_MAX_HOURS} hours ago is expired, never denied; one just inside is denied`, async () => {
    await accounts();
    const old = await cappedRun("nm000481");
    const recent = await cappedRun("nm000482");
    h.db.run("UPDATE publication_reviews SET auto_deny_at = datetime('now', ?) WHERE id = ?", [
      `-${AUTO_DENY_RESUME_MAX_HOURS} hours`,
      old.firstId,
    ]);
    h.db.run("UPDATE publication_reviews SET auto_deny_at = datetime('now', ?) WHERE id = ?", [
      `-${AUTO_DENY_RESUME_MAX_HOURS - 1} hours`,
      recent.firstId,
    ]);
    // One second past the limit.
    h.db.run(
      "UPDATE publication_reviews SET auto_deny_at = datetime(auto_deny_at, '-1 second') WHERE id = ?",
      [old.firstId],
    );
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 1, ended: 1 });
      expect(depositorMails(calls, "nm000481")).toHaveLength(0);
    });
    notResumed(old, "expired");
    expect(h.review(recent.firstId).auto_deny_state).toBe("denied");
  });

  test("an identifier-screen acknowledgment after the row was capped is an administrator's act; one before it is not", async () => {
    await accounts();
    const after = await cappedRun("nm000481");
    const before = await cappedRun("nm000482");
    for (const r of [after, before]) {
      h.db.run(
        "UPDATE publication_reviews SET auto_deny_at = datetime('now', '-30 minutes') WHERE id = ?",
        [r.firstId],
      );
    }
    h.db.run(
      "UPDATE publication_requests SET identifier_screen_ack_at = datetime('now', '-5 minutes'), identifier_screen_ack_by = ? WHERE id = ?",
      [adminId(), after.requestId],
    );
    h.db.run(
      "UPDATE publication_requests SET identifier_screen_ack_at = datetime('now', '-2 hours'), identifier_screen_ack_by = ? WHERE id = ?",
      [adminId(), before.requestId],
    );
    limit("100");
    await withMailCapture(async (calls) => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 1, ended: 1 });
      expect(depositorMails(calls, "nm000481")).toHaveLength(0);
    });
    notResumed(after, "administrator_decided");
    expect(h.review(before.firstId).auto_deny_state).toBe("denied");
  });

  test("one repository whose main cannot be read is skipped, and the rows after it are still resumed", async () => {
    await accounts();
    const unreadable = await cappedRun("nm000481");
    const b = await cappedRun("nm000482");
    const c = await cappedRun("nm000483");
    h.githubAnswer = (_req, path) =>
      path === "/repos/nemarDatasets/nm000481/git/ref/heads/main"
        ? new Response("upstream error", { status: 502 })
        : null;
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({
        read: 3,
        denied: 2,
        ended: 0,
        unverified: 1,
      });
    });
    expect(h.review(unreadable.firstId)).toMatchObject({
      auto_deny_state: "capped",
      auto_deny_resume_why: null,
    });
    expect(h.review(b.firstId).auto_deny_state).toBe("denied");
    expect(h.review(c.firstId).auto_deny_state).toBe("denied");
  });

  test(`${RESUME_MAX_UNVERIFIED_IN_A_ROW} unreadable repositories in a row stop the tick (GitHub is likely down)`, async () => {
    await accounts();
    const runs: FirstRun[] = [];
    for (const id of ["nm000481", "nm000482", "nm000483", "nm000484"])
      runs.push(await cappedRun(id));
    h.githubAnswer = (_req, path) =>
      /\/repos\/nemarDatasets\/nm00048[123]\/git\/ref\/heads\/main$/.test(path)
        ? new Response("upstream error", { status: 502 })
        : null;
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({
        read: RESUME_MAX_UNVERIFIED_IN_A_ROW,
        denied: 0,
        unverified: RESUME_MAX_UNVERIFIED_IN_A_ROW,
      });
    });
    expect(runs.every((r) => h.review(r.firstId).auto_deny_state === "capped")).toBe(true);
  });

  test("an old row whose request was already decided is recorded as not_requested, not expired", async () => {
    await accounts();
    const run = await cappedRun();
    h.db.run("UPDATE publication_reviews SET auto_deny_at = datetime('now', ?) WHERE id = ?", [
      `-${AUTO_DENY_RESUME_MAX_HOURS + 1} hours`,
      run.firstId,
    ]);
    h.db.run("UPDATE publication_requests SET status = 'published' WHERE id = ?", [run.requestId]);
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({ denied: 0, ended: 1 });
    });
    notResumed(run, "not_requested", "published");
  });

  test("a readable repository between unreadable ones resets the count: only consecutive failures stop the tick", async () => {
    await accounts();
    const ids = ["nm000481", "nm000482", "nm000483", "nm000484", "nm000485"];
    const runs: FirstRun[] = [];
    for (const id of ids) runs.push(await cappedRun(id));
    // Two unreadable, one readable, two unreadable: never three in a row.
    h.githubAnswer = (_req, path) =>
      /\/repos\/nemarDatasets\/nm00048[1245]\/git\/ref\/heads\/main$/.test(path)
        ? new Response("upstream error", { status: 502 })
        : null;
    limit("100");
    await withMailCapture(async () => {
      expect(await resumeCappedDenials(h.env())).toMatchObject({
        read: 5,
        denied: 1,
        unverified: 4,
      });
    });
    expect(h.review(runs[2]?.firstId ?? 0).auto_deny_state).toBe("denied");
  });
});
